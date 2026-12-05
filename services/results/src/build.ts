// Build one result revision (a BullMQ job inside the results service).
//  1. Page through the marks of the normalisation version (scoring API).
//  2. Get each candidate's date of birth (applications API) for the tie-break.
//  3. Rank: normalised marks desc, then fewer wrong answers, then earlier date
//     of birth, then lower roll number (fully deterministic).
//  4. Compare with the previous revision (what changed, for the candidate).
//  5. Write the entries + mark the revision ready + emit the event, in ONE
//     transaction; then write the Redis read model and schedule it.
import { createHash } from 'node:crypto';
import { asc, desc, eq, lt } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { addToOutbox, clock, Events, type Db, type Logger } from '@ph/shared';
import { dobHash, writeRevision } from './readmodel.ts';
import { recordSelections } from './departments.ts';
import { entries, inbox, outbox, revisions, SCHEMA } from './schema.ts';

type Mark = { sheetId: string; applicationNo: number; shift: number; keyVersion: number; normVersion: number; rawQ: number; wrong: number; normalisedC: number };

async function getJson<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(60_000) });
  if (!r.ok) throw new Error(`${init?.method ?? 'GET'} ${url} -> ${r.status}`);
  return (await r.json()) as T;
}

type Deps = { db: Db; redis: Redis; log: Logger; scoringUrl: string; applicationsUrl: string };

/** The published merit, fingerprinted: rank order + every mark and its trace (not the "previous" columns). */
export function meritHash(rows: { rank: number; applicationNo: number; normalisedC: number; rawQ: number; wrong: number; shift: number; sheetId: string; keyVersion: number; normVersion: number; dobHash: string }[]) {
  const h = createHash('sha256');
  for (const r of [...rows].sort((a, b) => a.rank - b.rank)) h.update(`${r.rank}|${r.applicationNo}|${r.normalisedC}|${r.rawQ}|${r.wrong}|${r.shift}|${r.sheetId}|${r.keyVersion}|${r.normVersion}|${r.dobHash}\n`);
  return h.digest('hex');
}

export async function buildRevision(d: Deps, revision: number) {
  const [rev] = await d.db.select().from(revisions).where(eq(revisions.revision, revision));
  if (!rev) throw new Error(`revision ${revision} not found`);
  if (rev.status === 'ready') return publishReadModel(d, revision);
  const t0 = performance.now();
  const { rows, changed, duplicates, prevRev } = await computeRows(d, rev);
  const hash = meritHash(rows);

  // 5. One transaction: entries + ready + event.
  await d.db.transaction(async (tx) => {
    await tx.delete(entries).where(eq(entries.revision, revision));
    // 14 columns x 3,000 rows = 42,000 parameters (Postgres allows at most 65,535 per statement).
    for (let i = 0; i < rows.length; i += 3_000) await tx.insert(entries).values(rows.slice(i, i + 3_000));
    await tx.update(revisions).set({ status: 'ready', entries: rows.length, changedFromPrevious: changed, duplicateRollNumbers: duplicates, meritHash: hash, readyAt: clock.now() }).where(eq(revisions.revision, revision));
    // Departments: record selections; queue a signed notice for each department whose selection changed.
    await recordSelections(tx, revision, rows, { reason: rev.reason, publishAt: rev.publishAt });
    await addToOutbox(tx, { outbox, inbox }, Events.ResultRevisionReady.make({ producer: SCHEMA, aggregateId: `revision-${revision}`, payload: { revision, normVersion: rev.normVersion, publishAt: rev.publishAt.toISOString(), reason: rev.reason, entries: rows.length, changedFromPrevious: changed } }));
  });
  await publishReadModel(d, revision);
  d.log.info({ revision, entries: rows.length, changed, duplicates, ms: Math.round(performance.now() - t0) }, 'result revision built');
}

/**
 * Compute a revision's merit list from the system's history: the marks of its
 * normalisation version (immutable, versioned data in scoring) and the
 * candidates' dates of birth. Used to build a revision and to REBUILD it.
 */
async function computeRows(d: Deps, rev: typeof revisions.$inferSelect) {
  const revision = rev.revision;
  // 1. Marks, by reference.
  const marks: Mark[] = [];
  for (let after: string | null = null; ; ) {
    const qs: URLSearchParams = new URLSearchParams({ normVersion: String(rev.normVersion), limit: '5000', ...(after ? { after } : {}) });
    const page: { items: Mark[]; next: string | null } = await getJson(`${d.scoringUrl}/marks?${qs}`);
    marks.push(...page.items);
    if (!page.next) break;
    after = page.next;
  }

  // One result per roll number. Two sheets for one roll number is a data error:
  // keep the lower sheet id (deterministic) and report the count.
  const byNo = new Map<number, Mark>();
  let duplicates = 0;
  for (const m of marks) {
    const cur = byNo.get(m.applicationNo);
    if (cur) {
      duplicates++;
      if (m.sheetId < cur.sheetId) byNo.set(m.applicationNo, m);
    } else byNo.set(m.applicationNo, m);
  }
  const list = [...byNo.values()];

  // 2. Dates of birth.
  const dob = new Map<number, string>();
  for (let i = 0; i < list.length; i += 10_000) {
    const nos = list.slice(i, i + 10_000).map((m) => m.applicationNo);
    for (const r of await getJson<{ applicationNo: number; dob: string }[]>(`${d.applicationsUrl}/applications/lookup-by-no`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ nos }) })) {
      dob.set(r.applicationNo, r.dob);
    }
  }
  // A sheet whose roll number has no applicant gets a sentinel DOB (sorts last
  // among ties) and cannot be looked up; it still keeps its place in the merit.
  const dobOf = (n: number) => dob.get(n) ?? '9999-12-31';

  // 3. Rank.
  list.sort((a, b) => b.normalisedC - a.normalisedC || a.wrong - b.wrong || dobOf(a.applicationNo).localeCompare(dobOf(b.applicationNo)) || a.applicationNo - b.applicationNo);

  // 4. Previous revision, for "what changed".
  const [prevRev] = await d.db.select().from(revisions).where(lt(revisions.revision, revision)).orderBy(desc(revisions.revision)).limit(1);
  const prev = new Map<number, { rank: number; normalisedC: number }>();
  if (prevRev?.status === 'ready') {
    for (const e of await d.db.select({ applicationNo: entries.applicationNo, rank: entries.rank, normalisedC: entries.normalisedC }).from(entries).where(eq(entries.revision, prevRev.revision))) {
      prev.set(e.applicationNo, e);
    }
  }

  const rows = list.map((m, i) => {
    const p = prev.get(m.applicationNo);
    return {
      revision,
      applicationNo: m.applicationNo,
      rank: i + 1,
      normalisedC: m.normalisedC,
      rawQ: m.rawQ,
      wrong: m.wrong,
      shift: m.shift,
      sheetId: m.sheetId,
      keyVersion: m.keyVersion,
      normVersion: m.normVersion,
      dobHash: dobHash(m.applicationNo, dobOf(m.applicationNo)),
      prevRevision: prevRev?.status === 'ready' ? prevRev.revision : null,
      prevRank: p?.rank ?? null,
      prevNormalisedC: p?.normalisedC ?? null,
    };
  });
  const changed = rows.filter((r) => r.prevRevision !== null && (r.prevRank !== r.rank || r.prevNormalisedC !== r.normalisedC)).length;

  return { rows, changed, duplicates, prevRev };
}

/**
 * Scenario 18: the merit list was deleted. Recompute it from history, rewrite
 * the entries and the read model, and report whether it matches what was
 * published (merit hash recorded at publication).
 */
export async function rebuildRevision(d: Deps, revision: number) {
  const [rev] = await d.db.select().from(revisions).where(eq(revisions.revision, revision));
  if (!rev || rev.status !== 'ready') throw new Error(`revision ${revision} is not a published (ready) revision`);
  const { rows } = await computeRows(d, rev);
  const hash = meritHash(rows);
  await d.db.transaction(async (tx) => {
    await tx.delete(entries).where(eq(entries.revision, revision));
    for (let i = 0; i < rows.length; i += 3_000) await tx.insert(entries).values(rows.slice(i, i + 3_000));
  });
  await publishReadModel(d, revision);
  return { revision, entries: rows.length, publishedHash: rev.meritHash, rebuiltHash: hash, matches: rev.meritHash === hash };
}

/** (Re)write a ready revision into the Redis read model. Idempotent; also used to rebuild. */
export async function publishReadModel(d: { db: Db; redis: Redis }, revision: number) {
  const [rev] = await d.db.select().from(revisions).where(eq(revisions.revision, revision));
  if (!rev || rev.status !== 'ready') return;
  const rows = await d.db.select().from(entries).where(eq(entries.revision, revision)).orderBy(asc(entries.rank));
  await writeRevision(
    d.redis,
    revision,
    { reason: rev.reason, publishAt: rev.publishAt, total: rows.length },
    rows.map((e) => ({
      applicationNo: e.applicationNo,
      rank: e.rank,
      normalised: e.normalisedC / 100,
      raw: e.rawQ / 4,
      shift: e.shift,
      keyVersion: e.keyVersion,
      normVersion: e.normVersion,
      dobHash: e.dobHash,
      previous: e.prevRevision ? { revision: e.prevRevision, rank: e.prevRank, normalised: e.prevNormalisedC === null ? null : e.prevNormalisedC / 100 } : null,
    })),
  );
}
