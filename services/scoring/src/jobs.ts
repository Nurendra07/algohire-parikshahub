// Scoring steps shared by the scoring service and the scoring WORKER.
//
// Re-score saga after a key change:
//   startRescore   (service)  new key version + run + chunk list, ONE transaction
//   scoreChunk     (worker)   score every sheet of a chunk against the new key
//   normalise      (worker)   when all chunks are done: new normalisation version
//                             + marks for every sheet -> scoring.marks_revised
// What happens when a step fails:
//   - a chunk job that crashes is retried (BullMQ stall/retry); its scores are
//     INSERT .. ON CONFLICT DO NOTHING on (sheet, key version), so a retry
//     never scores twice
//   - normalise refuses (NotReady) while a shift has sheets awaiting human
//     review or unscored sheets; it is retried with back-off, and a sweeper
//     re-queues it every 30 s
//   - nothing is half-published: a normalisation version and all its marks
//     commit in one transaction
import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { addToOutbox, clock, Events, type Db, type Logger, type Tx } from '@ph/shared';
import { answerKeys, inbox, marks, normalisations, outbox, rescoreChunks, rescoreRuns, SCHEMA, scores, sheets } from './schema.ts';
import { normaliseC, scoreSheet, stats, type Key } from './scoring.ts';

export const QUEUE = 'scoring';
export const CHUNK_SIZE = 1_000;
export const SHIFTS = [1, 2, 3];
export const CRASH_KEY = 'fault:scoring:crash_after';
const SCORABLE = ['read', 'resolved'] as const;

export type Job = { kind: 'chunk'; runId: string; chunkNo: number } | { kind: 'normalise'; runId?: string; reason: string; faultyShift?: number };
export type Deps = { db: Db; log: Logger; redis: Redis; enqueue: (job: Job, jobId: string) => Promise<unknown> };

export class NotReady extends Error {}

export async function latestKey(db: Pick<Db, 'select'>, shift: number) {
  const [k] = await db.select().from(answerKeys).where(eq(answerKeys.shift, shift)).orderBy(desc(answerKeys.version)).limit(1);
  return k;
}

type SheetRow = typeof sheets.$inferSelect;

/** Score sheets against one key version. Idempotent per (sheet, version). */
export async function scoreSheets(tx: Tx, rows: SheetRow[], key: { version: number; key: Key }) {
  const values = rows
    .filter((r) => r.marks && r.applicationNo !== null && r.shift !== null)
    .map((r) => {
      const s = scoreSheet(r.marks!, key.key);
      return { sheetId: r.sheetId, keyVersion: key.version, shift: r.shift!, applicationNo: r.applicationNo!, ...s, scoredAt: clock.now() };
    });
  for (let i = 0; i < values.length; i += 2_000) await tx.insert(scores).values(values.slice(i, i + 2_000)).onConflictDoNothing();
  return values.length;
}

/** Publish a key version and plan the re-score of its shift, atomically. */
export async function publishKeyAndPlan(
  d: Deps,
  args: { shift: number; key: Key; status: 'provisional' | 'final'; reason: string },
): Promise<{ version: number; runId: string; sheets: number; chunks: number }> {
  const runId = randomUUID();
  const out = await d.db.transaction(async (tx) => {
    // Serialise key publication per shift.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('scoring-key'), ${args.shift})`);
    const prev = await latestKey(tx, args.shift);
    const version = (prev?.version ?? 0) + 1;
    await tx.insert(answerKeys).values({ shift: args.shift, version, status: args.status, key: args.key, reason: args.reason, publishedAt: clock.now() });

    const ids = await tx
      .select({ sheetId: sheets.sheetId })
      .from(sheets)
      .where(and(eq(sheets.shift, args.shift), inArray(sheets.status, [...SCORABLE])))
      .orderBy(asc(sheets.sheetId));
    const chunkRows = [];
    for (let i = 0, n = 0; i < ids.length; i += CHUNK_SIZE, n++) {
      const part = ids.slice(i, i + CHUNK_SIZE);
      chunkRows.push({ runId, chunkNo: n, firstSheetId: part[0]!.sheetId, lastSheetId: part[part.length - 1]!.sheetId, status: 'pending' as const });
    }
    await tx.insert(rescoreRuns).values({ id: runId, shift: args.shift, keyVersion: version, reason: args.reason, step: chunkRows.length ? 'scoring' : 'normalising', totalSheets: ids.length, chunks: chunkRows.length, createdAt: clock.now() });
    for (let i = 0; i < chunkRows.length; i += 1_000) await tx.insert(rescoreChunks).values(chunkRows.slice(i, i + 1_000));
    await addToOutbox(tx, { outbox, inbox }, Events.KeyPublished.make({ producer: SCHEMA, aggregateId: `shift-${args.shift}`, payload: { shift: args.shift, version, status: args.status, reason: args.reason } }));
    return { version, sheets: ids.length, chunks: chunkRows.length };
  });
  await queueRunWork(d, runId);
  d.log.info({ runId, shift: args.shift, ...out }, 'key published; re-score planned');
  return { ...out, runId };
}

/** (Re)queue whatever a run still needs. Stable job ids prevent doubles. */
export async function queueRunWork(d: Deps, runId: string) {
  const [run] = await d.db.select().from(rescoreRuns).where(eq(rescoreRuns.id, runId));
  if (!run || run.step === 'completed') return;
  if (run.step === 'scoring') {
    const pending = await d.db.select({ chunkNo: rescoreChunks.chunkNo }).from(rescoreChunks).where(and(eq(rescoreChunks.runId, runId), eq(rescoreChunks.status, 'pending')));
    for (const c of pending) await d.enqueue({ kind: 'chunk', runId, chunkNo: c.chunkNo }, `chunk-${runId}-${c.chunkNo}`);
    if (pending.length === 0) await advanceToNormalise(d, runId);
  } else {
    await d.enqueue({ kind: 'normalise', runId, reason: run.reason }, `normalise-${runId}`);
  }
}

async function advanceToNormalise(d: Deps, runId: string) {
  const [run] = await d.db.update(rescoreRuns).set({ step: 'normalising' }).where(and(eq(rescoreRuns.id, runId), eq(rescoreRuns.step, 'scoring'))).returning();
  const reason = run?.reason ?? (await d.db.select().from(rescoreRuns).where(eq(rescoreRuns.id, runId)))[0]?.reason ?? 'rescore';
  await d.enqueue({ kind: 'normalise', runId, reason }, `normalise-${runId}`);
}

/** Worker: score one chunk of a run. */
export async function scoreChunk(d: Deps, runId: string, chunkNo: number): Promise<number> {
  const [run] = await d.db.select().from(rescoreRuns).where(eq(rescoreRuns.id, runId));
  const [chunk] = await d.db.select().from(rescoreChunks).where(and(eq(rescoreChunks.runId, runId), eq(rescoreChunks.chunkNo, chunkNo)));
  if (!run || !chunk || chunk.status === 'done') return 0;
  await d.db.update(rescoreChunks).set({ attempts: chunk.attempts + 1 }).where(and(eq(rescoreChunks.runId, runId), eq(rescoreChunks.chunkNo, chunkNo)));
  const [key] = await d.db.select().from(answerKeys).where(and(eq(answerKeys.shift, run.shift), eq(answerKeys.version, run.keyVersion)));
  const rows = await d.db
    .select()
    .from(sheets)
    .where(and(eq(sheets.shift, run.shift), inArray(sheets.status, [...SCORABLE]), gte(sheets.sheetId, chunk.firstSheetId), lte(sheets.sheetId, chunk.lastSheetId)))
    .orderBy(asc(sheets.sheetId));
  // Score in slices so a crash (real or injected) can land in the middle.
  let n = 0;
  for (let i = 0; i < rows.length; i += 100) {
    n += await d.db.transaction((tx) => scoreSheets(tx, rows.slice(i, i + 100), key!));
    await maybeCrash(d, 100);
  }
  await d.db.update(rescoreChunks).set({ status: 'done' }).where(and(eq(rescoreChunks.runId, runId), eq(rescoreChunks.chunkNo, chunkNo)));
  const [left] = await d.db.select({ n: sql<number>`count(*)::int` }).from(rescoreChunks).where(and(eq(rescoreChunks.runId, runId), eq(rescoreChunks.status, 'pending')));
  if ((left?.n ?? 0) === 0) await advanceToNormalise(d, runId);
  return n;
}

/** Fault injection (scenario 11): exit hard after N more sheets are scored. */
async function maybeCrash(d: Deps, scored: number) {
  if (!(await d.redis.exists(CRASH_KEY))) return;
  const left = await d.redis.decrby(CRASH_KEY, scored);
  if (left <= 0) {
    await d.redis.del(CRASH_KEY);
    d.log.warn('fault injection: scoring worker crashing now (mid-chunk)');
    process.exit(137);
  }
}

/**
 * Worker: compute a new normalisation version over all shifts and write every
 * sheet's marks, in one transaction. Throws NotReady (retried) when a shift
 * has sheets awaiting review or not yet scored against its latest key.
 */
export async function normalise(d: Deps, runId: string | undefined, reason: string, faultyShift?: number): Promise<number | undefined> {
  if (runId) {
    const [run] = await d.db.select().from(rescoreRuns).where(eq(rescoreRuns.id, runId));
    if (!run || run.step === 'completed') return run?.normVersion ?? undefined;
  }
  const keyVersions: Record<string, number> = {};
  let allFinal = true;
  for (const shift of SHIFTS) {
    const counts = await d.db
      .select({ status: sheets.status, n: sql<number>`count(*)::int` })
      .from(sheets)
      .where(eq(sheets.shift, shift))
      .groupBy(sheets.status);
    const c = Object.fromEntries(counts.map((x) => [x.status, x.n])) as Record<string, number>;
    const eligible = (c.read ?? 0) + (c.resolved ?? 0);
    const inReview = c.needs_review ?? 0;
    if (eligible === 0 && inReview === 0) continue;
    const key = await latestKey(d.db, shift);
    if (!key) throw new NotReady(`shift ${shift} has sheets but no answer key`);
    if (inReview > 0) throw new NotReady(`shift ${shift}: ${inReview} sheet(s) awaiting human review`);
    // Top up: score any eligible sheet that missed this key version (e.g. arrived mid-plan).
    for (;;) {
      const missing = await d.db.execute<SheetRow>(sql`
        select s.sheet_id as "sheetId", s.application_no as "applicationNo", s.shift, s.status, s.marks,
               s.unreadable, s.image_key as "imageKey", s.sha256, s.reviewed_by as "reviewedBy", s.reviewed_at as "reviewedAt"
          from ${sheets} s
         where s.shift = ${shift} and s.status in ('read', 'resolved')
           and not exists (select 1 from ${scores} x where x.sheet_id = s.sheet_id and x.key_version = ${key.version})
         limit 2000`);
      if (missing.rows.length === 0) break;
      await d.db.transaction((tx) => scoreSheets(tx, missing.rows.map((r) => ({ ...r, applicationNo: r.applicationNo === null ? null : Number(r.applicationNo) })), key));
    }
    keyVersions[String(shift)] = key.version;
    if (key.status !== 'final') allFinal = false;
  }

  const rows = (
    await Promise.all(
      Object.entries(keyVersions).map(([shift, v]) =>
        d.db
          .select({ sheetId: scores.sheetId, applicationNo: scores.applicationNo, shift: scores.shift, rawQ: scores.rawQ, wrong: scores.wrong, keyVersion: scores.keyVersion })
          .from(scores)
          .innerJoin(sheets, eq(sheets.sheetId, scores.sheetId))
          .where(and(eq(scores.shift, Number(shift)), eq(scores.keyVersion, v), inArray(sheets.status, [...SCORABLE]))),
      ),
    )
  ).flat();

  const shiftStats: Record<string, ReturnType<typeof stats>> = {};
  for (const shift of Object.keys(keyVersions)) shiftStats[shift] = stats(rows.filter((r) => String(r.shift) === shift).map((r) => r.rawQ));
  const overall = stats(rows.map((r) => r.rawQ));
  // Fault injection (scenario 14): a WRONG normalisation for one shift, as if the
  // shift mean had been computed from the wrong data. Recorded in the reason.
  if (faultyShift && shiftStats[String(faultyShift)]) {
    shiftStats[String(faultyShift)] = { ...shiftStats[String(faultyShift)]!, mean: shiftStats[String(faultyShift)]!.mean + 5 };
    d.log.warn({ faultyShift }, 'fault injection: shift mean deliberately wrong in this normalisation');
  }

  return d.db.transaction(async (tx) => {
    if (runId) {
      const [run] = await tx.select().from(rescoreRuns).where(eq(rescoreRuns.id, runId)).for('update');
      if (!run || run.step === 'completed') return run?.normVersion ?? undefined;
    }
    const [nv] = await tx.insert(normalisations).values({ keyVersions, stats: { shifts: shiftStats, overall }, reason, createdAt: clock.now() }).returning();
    const version = nv!.version;
    const values = rows.map((r) => ({
      normVersion: version,
      sheetId: r.sheetId,
      applicationNo: r.applicationNo,
      shift: r.shift,
      keyVersion: r.keyVersion,
      rawQ: r.rawQ,
      wrong: r.wrong,
      normalisedC: normaliseC(r.rawQ, shiftStats[String(r.shift)]!, overall),
    }));
    for (let i = 0; i < values.length; i += 5_000) await tx.insert(marks).values(values.slice(i, i + 5_000));
    if (runId) await tx.update(rescoreRuns).set({ step: 'completed', normVersion: version, completedAt: clock.now(), lastError: null }).where(eq(rescoreRuns.id, runId));
    await addToOutbox(tx, { outbox, inbox }, Events.MarksRevised.make({ producer: SCHEMA, aggregateId: `norm-${version}`, payload: { normVersion: version, keyVersions, allKeysFinal: allFinal, sheets: values.length, reason } }));
    d.log.info({ normVersion: version, sheets: values.length, keyVersions }, 'normalisation published');
    return version;
  });
}
