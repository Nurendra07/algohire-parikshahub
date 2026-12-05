// Scoring service: answer keys (versioned), sheet scores, human review,
// normalisation versions and the "why did my marks change" explanation.
// Bulk scoring and normalisation run in the scoring WORKER (workers/scoring).
//
//  scanning.sheet_received   -> local sheet copy; scored at once if a key exists
//  POST /keys                -> key v1 for a shift (+ score everything)
//  POST /keys/:shift/revisions -> revised key (+ re-score saga -> normalise)
//  GET/POST /review          -> human review queue for unreadable sheets
//  GET /candidates/:no/marks -> marks history + per-question reasons for changes
import { fileURLToPath } from 'node:url';
import { and, asc, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { addManyToOutbox, addToOutbox, clock, createQueue, env, every, Events, HttpError, runService, streamFor } from '@ph/shared';
import { CRASH_KEY, latestKey, publishKeyAndPlan, QUEUE, queueRunWork, scoreSheets, type Deps, type Job } from './jobs.ts';
import { answerKeys, attendance, inbox, marks, normalisations, objections, outbox, rescoreChunks, rescoreRuns, SCHEMA, scores, sheets } from './schema.ts';
import { explainChange, QUESTIONS, reviseKey, type Key } from './scoring.ts';
import { applyFlags, recordAttendance } from './attendance.ts';

const tables = { outbox, inbox };
const queue = createQueue<Job>(QUEUE, env('REDIS_URL'));

async function enqueue(job: Job, jobId: string) {
  const existing = await queue.queue.getJob(jobId);
  if (existing) {
    const state = await existing.getState();
    if (state !== 'completed' && state !== 'failed') return;
    await existing.remove();
  }
  await queue.add(job.kind, job, { jobId, attempts: 8, backoff: { type: 'exponential', delay: 2_000 } });
}

const Answer = z.string().regex(/^[ABCD](\|[ABCD])*$/); // 'B' or 'A|C' (several correct)
const NewKey = z.object({
  shift: z.number().int().min(1).max(3),
  answers: z.array(Answer).length(QUESTIONS),
  dropped: z.array(z.number().int().min(1).max(QUESTIONS)).default([]),
  status: z.enum(['provisional', 'final']).default('provisional'),
  reason: z.string().min(1).default('provisional key'),
});
const Revision = z.object({
  changes: z.array(z.object({ q: z.number().int().min(1).max(QUESTIONS), accept: z.array(z.enum(['A', 'B', 'C', 'D'])).min(1) })).default([]),
  drop: z.array(z.number().int().min(1).max(QUESTIONS)).default([]),
  status: z.enum(['provisional', 'final']).default('final'),
  reason: z.string().min(1),
});

let deps: Deps;

await runService({
  name: SCHEMA,
  tables,
  migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  subscribe: [streamFor('scanning'), streamFor('payments')],
  handlers: ({ db }) => ({
    [Events.SheetReceived.type]: async (tx, e) => {
      if (!Events.SheetReceived.is(e)) return;
      const p = e.payload;
      const [row] = await tx
        .insert(sheets)
        .values({ sheetId: p.sheetId, applicationNo: p.applicationNo, shift: p.shift, status: p.status, marks: p.marks, unreadable: p.unreadable, imageKey: p.imageKey, sha256: p.sha256, hubId: p.hubId })
        .onConflictDoNothing()
        .returning();
      // Attendance may already say "absent" (or another shift): flag before scoring.
      if (row?.applicationNo !== null && row?.applicationNo !== undefined) await applyFlags(tx, [row.applicationNo]);
      const [fresh] = row ? await tx.select().from(sheets).where(eq(sheets.sheetId, row.sheetId)) : [];
      // A readable sheet arriving after a key exists is scored right away.
      if (fresh && fresh.status === 'read' && fresh.shift) {
        const key = await latestKey(tx, fresh.shift);
        if (key) await scoreSheets(tx, [fresh], key);
      }
      void db;
    },
    // An objection fee was paid: the objection is filed (once; status only moves forward).
    [Events.PaymentSucceeded.type]: async (tx, e) => {
      if (!Events.PaymentSucceeded.is(e) || e.payload.purpose !== 'objection') return;
      await tx
        .update(objections)
        .set({ status: 'filed', paidAt: clock.now() })
        .where(and(eq(objections.id, e.payload.reference), eq(objections.status, 'awaiting_payment')));
    },
  }),
  background: (ctx) => {
    deps = { db: ctx.db, log: ctx.log, redis: ctx.redis, enqueue };
    return [
      // Sweeper: any unfinished re-score run gets its remaining work re-queued.
      every(30_000, ctx.log, 'rescore sweeper', async () => {
        const open = await ctx.db.select({ id: rescoreRuns.id }).from(rescoreRuns).where(inArray(rescoreRuns.step, ['scoring', 'normalising']));
        for (const r of open) await queueRunWork(deps, r.id);
      }),
    ];
  },
  routes: (app, { db, redis }) => {
    // ----- answer keys -----
    app.post('/keys', async (req, res) => {
      const k = NewKey.parse(req.body);
      const key: Key = k.answers.map((a, i) => ({ accept: a.split('|').sort(), dropped: k.dropped.includes(i + 1) }));
      res.status(201).json(await publishKeyAndPlan(deps, { shift: k.shift, key, status: k.status, reason: k.reason }));
    });

    app.post('/keys/:shift/revisions', async (req, res) => {
      const shift = z.coerce.number().int().min(1).max(3).parse(req.params.shift);
      const r = Revision.parse(req.body);
      const prev = await latestKey(db, shift);
      if (!prev) throw new HttpError(409, `shift ${shift} has no key to revise`);
      const key = reviseKey(prev.key, r.changes, r.drop);
      res.status(201).json(await publishKeyAndPlan(deps, { shift, key, status: r.status, reason: r.reason }));
    });

    app.get('/keys/:shift', async (req, res) => {
      const shift = z.coerce.number().int().parse(req.params.shift);
      res.json(await db.select().from(answerKeys).where(eq(answerKeys.shift, shift)).orderBy(asc(answerKeys.version)));
    });

    app.get('/rescore-runs/:id', async (req, res) => {
      const id = z.uuid().parse(req.params.id);
      const [run] = await db.select().from(rescoreRuns).where(eq(rescoreRuns.id, id));
      if (!run) throw new HttpError(404, 'run not found');
      const counts = await db.select({ status: rescoreChunks.status, n: sql<number>`count(*)::int` }).from(rescoreChunks).where(eq(rescoreChunks.runId, id)).groupBy(rescoreChunks.status);
      res.json({ ...run, chunkCounts: Object.fromEntries(counts.map((c) => [c.status, c.n])) });
    });

    // ----- answer-key objections (Rs 100 per question, refunded if upheld) -----
    app.post('/objections', async (req, res) => {
      const o = z
        .object({
          applicationId: z.uuid(),
          applicationNo: z.number().int().positive(),
          shift: z.number().int().min(1).max(3),
          question: z.number().int().min(1).max(QUESTIONS),
          proposed: z.array(z.enum(['A', 'B', 'C', 'D'])).min(1),
          reason: z.string().min(1).max(1_000),
        })
        .parse(req.body);
      if (!(await latestKey(db, o.shift))) throw new HttpError(409, `no answer key published for shift ${o.shift}`);
      const id = randomUUID();
      const created = await db.transaction(async (tx) => {
        const [row] = await tx.insert(objections).values({ id, ...o, status: 'awaiting_payment', createdAt: clock.now() }).onConflictDoNothing().returning();
        if (!row) return null;
        await addToOutbox(tx, tables, Events.ObjectionRaised.make({ producer: SCHEMA, aggregateId: id, payload: { objectionId: id, applicationId: o.applicationId, applicationNo: o.applicationNo, shift: o.shift, question: o.question, amountPaise: 100_00 } }));
        return row;
      });
      if (!created) {
        const [existing] = await db.select().from(objections).where(and(eq(objections.applicationNo, o.applicationNo), eq(objections.shift, o.shift), eq(objections.question, o.question)));
        return void res.status(200).json({ objectionId: existing!.id, status: existing!.status, duplicate: true });
      }
      res.status(201).json({ objectionId: id, status: 'awaiting_payment', fee: 100, pay: { purpose: 'objection', reference: id } });
    });

    app.get('/objections/:id', async (req, res) => {
      const [o] = await db.select().from(objections).where(eq(objections.id, z.uuid().parse(req.params.id)));
      if (!o) throw new HttpError(404, 'objection not found');
      res.json(o);
    });

    app.get('/objections', async (req, res) => {
      const q = z.object({ shift: z.coerce.number().int().optional() }).parse(req.query);
      res.json(
        await db
          .select({ shift: objections.shift, question: objections.question, status: objections.status, n: sql<number>`count(*)::int` })
          .from(objections)
          .where(q.shift ? eq(objections.shift, q.shift) : undefined)
          .groupBy(objections.shift, objections.question, objections.status)
          .orderBy(objections.shift, objections.question),
      );
    });

    /**
     * Experts decide a question. Every FILED objection on it moves to upheld
     * or rejected exactly once (conditional update). Upheld ones emit
     * scoring.objection_upheld, and payments refunds each fee once. Repeating a
     * decision changes nothing.
     */
    app.post('/objections/decisions', async (req, res) => {
      const d = z.object({ shift: z.number().int().min(1).max(3), question: z.number().int().min(1).max(QUESTIONS), upheld: z.boolean() }).parse(req.body);
      const decided = await db.transaction(async (tx) => {
        const rows = await tx
          .update(objections)
          .set({ status: d.upheld ? 'upheld' : 'rejected', decidedAt: clock.now() })
          .where(and(eq(objections.shift, d.shift), eq(objections.question, d.question), eq(objections.status, 'filed')))
          .returning();
        if (d.upheld) {
          await addManyToOutbox(tx, tables, rows.map((o) => Events.ObjectionUpheld.make({ producer: SCHEMA, aggregateId: o.id, payload: { objectionId: o.id, applicationId: o.applicationId, shift: o.shift, question: o.question } })));
        }
        return rows.length;
      });
      res.json({ shift: d.shift, question: d.question, upheld: d.upheld, decided });
    });

    // ----- attendance from centres (late, duplicated, out of order) -----
    app.post('/attendance', async (req, res) => {
      const b = z
        .object({
          centreId: z.number().int(),
          records: z.array(z.object({ applicationNo: z.number().int().positive(), shift: z.number().int().min(1).max(3), status: z.enum(['present', 'absent']), recordedAt: z.iso.datetime() })).min(1).max(5_000),
        })
        .parse(req.body);
      res.json(await db.transaction((tx) => recordAttendance(tx, b.centreId, b.records)));
    });
    app.get('/attendance/:applicationNo', async (req, res) => {
      const [a] = await db.select().from(attendance).where(eq(attendance.applicationNo, z.coerce.number().int().parse(req.params.applicationNo)));
      if (!a) throw new HttpError(404, 'no attendance recorded');
      res.json(a);
    });
    app.get('/flags', async (_req, res) => {
      res.json(await db.select({ sheetId: sheets.sheetId, applicationNo: sheets.applicationNo, shift: sheets.shift, reason: sheets.flagReason, flaggedAt: sheets.flaggedAt }).from(sheets).where(eq(sheets.status, 'flagged')).limit(500));
    });

    // ----- human review (scenario 8 rule: a shift's normalisation waits for this queue) -----
    app.get('/review', async (req, res) => {
      const { shift } = z.object({ shift: z.coerce.number().int().optional() }).parse(req.query);
      res.json(
        await db
          .select({ sheetId: sheets.sheetId, shift: sheets.shift, applicationNo: sheets.applicationNo, unreadable: sheets.unreadable, imageKey: sheets.imageKey, marks: sheets.marks })
          .from(sheets)
          .where(and(eq(sheets.status, 'needs_review'), shift ? eq(sheets.shift, shift) : undefined))
          .orderBy(asc(sheets.sheetId))
          .limit(500),
      );
    });

    app.post('/review/:sheetId', async (req, res) => {
      const { marks: m, reviewer } = z.object({ marks: z.string().regex(/^[ABCD-]+$/).length(QUESTIONS), reviewer: z.string().min(1) }).parse(req.body);
      const out = await db.transaction(async (tx) => {
        const [row] = await tx
          .update(sheets)
          .set({ status: 'resolved', marks: m, reviewedBy: reviewer, reviewedAt: clock.now() })
          .where(and(eq(sheets.sheetId, req.params.sheetId), eq(sheets.status, 'needs_review')))
          .returning();
        if (!row) throw new HttpError(409, 'sheet is not awaiting review');
        const key = row.shift ? await latestKey(tx, row.shift) : undefined;
        if (key) await scoreSheets(tx, [row], key);
        return row;
      });
      res.json({ sheetId: out.sheetId, status: out.status });
    });

    // ----- candidate view: marks and WHY they changed -----
    app.get('/candidates/:applicationNo/marks', async (req, res) => {
      const applicationNo = z.coerce.number().int().parse(req.params.applicationNo);
      const all = await db.select().from(marks).where(eq(marks.applicationNo, applicationNo)).orderBy(asc(marks.normVersion));
      if (all.length === 0) throw new HttpError(404, 'no marks yet');
      // A candidate has one answer sheet; follow the sheet behind the latest mark.
      const sheetId = all[all.length - 1]!.sheetId;
      const history = all.filter((h) => h.sheetId === sheetId);
      const [sheet] = await db.select().from(sheets).where(eq(sheets.sheetId, sheetId));
      const norms = new Map((await db.select().from(normalisations).where(inArray(normalisations.version, history.map((h) => h.normVersion)))).map((n) => [n.version, n]));
      const keyCache = new Map<number, Key>();
      const keyFor = async (shift: number, v: number) => {
        if (!keyCache.has(v)) keyCache.set(v, (await db.select().from(answerKeys).where(and(eq(answerKeys.shift, shift), eq(answerKeys.version, v))))[0]!.key);
        return keyCache.get(v)!;
      };
      const view = history.map((h) => ({
        normVersion: h.normVersion,
        keyVersion: h.keyVersion,
        raw: h.rawQ / 4,
        normalised: h.normalisedC / 100,
        wrong: h.wrong,
        normalisationReason: norms.get(h.normVersion)?.reason,
      }));
      const changes = [];
      for (let i = 1; i < history.length; i++) {
        const a = history[i - 1]!, b = history[i]!;
        if (a.rawQ === b.rawQ && a.normalisedC === b.normalisedC && a.keyVersion === b.keyVersion) continue;
        const sa = norms.get(a.normVersion)!.stats, sb = norms.get(b.normVersion)!.stats;
        changes.push({
          from: { normVersion: a.normVersion, keyVersion: a.keyVersion, raw: a.rawQ / 4, normalised: a.normalisedC / 100 },
          to: { normVersion: b.normVersion, keyVersion: b.keyVersion, raw: b.rawQ / 4, normalised: b.normalisedC / 100 },
          reason: norms.get(b.normVersion)?.reason,
          answerKey: a.keyVersion === b.keyVersion || !sheet?.marks ? null : explainChange(sheet.marks, await keyFor(b.shift, a.keyVersion), await keyFor(b.shift, b.keyVersion)),
          normalisation: {
            shiftMean: [sa.shifts[String(b.shift)]?.mean, sb.shifts[String(b.shift)]?.mean],
            shiftSd: [sa.shifts[String(b.shift)]?.sd, sb.shifts[String(b.shift)]?.sd],
            overallMean: [sa.overall.mean, sb.overall.mean],
            overallSd: [sa.overall.sd, sb.overall.sd],
          },
        });
      }
      // Trace (invariant 5): the sheet image, key and normalisation behind the current mark.
      const cur = history[history.length - 1]!;
      res.json({ applicationNo, current: view[view.length - 1], trace: { sheetId: cur.sheetId, imageKey: sheet?.imageKey, keyVersion: cur.keyVersion, normVersion: cur.normVersion }, history: view, changes });
    });

    app.get('/sheets/:sheetId', async (req, res) => {
      const [row] = await db.select().from(sheets).where(eq(sheets.sheetId, req.params.sheetId));
      if (!row) throw new HttpError(404, 'sheet not known to scoring yet');
      const sc = await db.select({ keyVersion: scores.keyVersion, raw: sql<number>`${scores.rawQ} / 4.0` }).from(scores).where(eq(scores.sheetId, row.sheetId)).orderBy(asc(scores.keyVersion));
      res.json({ ...row, scores: sc });
    });

    // Paged marks of one normalisation version (results read this by reference).
    app.get('/marks', async (req, res) => {
      const q = z.object({ normVersion: z.coerce.number().int(), after: z.string().optional(), limit: z.coerce.number().int().min(1).max(5_000).default(1_000) }).parse(req.query);
      const rows = await db.select().from(marks).where(and(eq(marks.normVersion, q.normVersion), q.after ? gt(marks.sheetId, q.after) : undefined)).orderBy(asc(marks.sheetId)).limit(q.limit);
      res.json({ items: rows, next: rows.length === q.limit ? rows[rows.length - 1]!.sheetId : null });
    });

    app.get('/normalisations/latest', async (_req, res) => {
      const [n] = await db.select().from(normalisations).orderBy(desc(normalisations.version)).limit(1);
      if (!n) throw new HttpError(404, 'no normalisation yet');
      res.json(n);
    });

    /**
     * Readiness gate for publication (invariant 6): every shift's key in this
     * normalisation is FINAL, no sheet awaits review, and every scorable sheet
     * has a mark in it.
     */
    app.get('/normalisations/:version/readiness', async (req, res) => {
      const version = z.coerce.number().int().parse(req.params.version);
      const [n] = await db.select().from(normalisations).where(eq(normalisations.version, version));
      if (!n) throw new HttpError(404, 'no such normalisation');
      const notFinal: string[] = [];
      for (const [shift, v] of Object.entries(n.keyVersions)) {
        const [k] = await db.select().from(answerKeys).where(and(eq(answerKeys.shift, Number(shift)), eq(answerKeys.version, v)));
        if (k?.status !== 'final') notFinal.push(`shift ${shift} key v${v} is ${k?.status ?? 'missing'}`);
        const latest = await latestKey(db, Number(shift));
        if (latest && latest.version !== v) notFinal.push(`shift ${shift} has a newer key (v${latest.version})`);
      }
      const [review] = await db.select({ n: sql<number>`count(*)::int` }).from(sheets).where(eq(sheets.status, 'needs_review'));
      const missing = await db.execute(sql`
        select count(*)::int as n from ${sheets} s
         where s.status in ('read', 'resolved') and s.shift is not null
           and not exists (select 1 from ${marks} m where m.norm_version = ${version} and m.sheet_id = s.sheet_id)`);
      const missingN = Number((missing.rows[0] as { n: number }).n);
      const reasons = [...notFinal, ...(review?.n ? [`${review.n} sheet(s) awaiting human review`] : []), ...(missingN ? [`${missingN} scorable sheet(s) not in this normalisation`] : [])];
      res.json({ version, ready: reasons.length === 0, reasons, keyVersions: n.keyVersions });
    });

    app.post('/admin/normalise', async (req, res) => {
      const { reason, faultyShift } = z.object({ reason: z.string().default('manual normalisation'), faultyShift: z.number().int().min(1).max(3).optional() }).parse(req.body ?? {});
      const jobId = `normalise-manual-${clock.nowMs()}`;
      await enqueue({ kind: 'normalise', reason, faultyShift }, jobId);
      res.status(202).json({ queued: jobId });
    });

    app.post('/admin/faults', async (req, res) => {
      const { crashAfter } = z.object({ crashAfter: z.number().int().min(0) }).parse(req.body);
      if (crashAfter === 0) await redis.del(CRASH_KEY);
      else await redis.set(CRASH_KEY, String(crashAfter));
      res.json({ crashAfter });
    });

    /**
     * Invariant 5: every mark traces to a sheet (with an image), a score for
     * the same key version, and a normalisation version. Plus: no sheet scored
     * twice against one key (guaranteed by the primary key; checked anyway).
     */
    app.get('/admin/invariants', async (_req, res) => {
      const untraceable = await db.execute(sql`
        select m.norm_version, m.sheet_id from ${marks} m
          left join ${scores} s on s.sheet_id = m.sheet_id and s.key_version = m.key_version
          left join ${sheets} sh on sh.sheet_id = m.sheet_id
          left join ${normalisations} n on n.version = m.norm_version
         where s.sheet_id is null or sh.image_key is null or n.version is null
         limit 100`);
      const doubleScored = await db.execute(sql`select sheet_id, key_version from ${scores} group by 1, 2 having count(*) > 1 limit 100`);
      const [latest] = await db.select().from(normalisations).orderBy(desc(normalisations.version)).limit(1);
      const notInLatest = latest
        ? await db.execute(sql`
            select s.sheet_id from ${sheets} s
             where s.status in ('read', 'resolved') and s.shift is not null
               and not exists (select 1 from ${marks} m where m.norm_version = ${latest.version} and m.sheet_id = s.sheet_id)
             limit 100`)
        : { rows: [] };
      const [review] = await db.select({ n: sql<number>`count(*)::int` }).from(sheets).where(eq(sheets.status, 'needs_review'));
      // Scenario 15: a flagged sheet (e.g. candidate marked absent) must not be in any normalisation made after it was flagged.
      const flaggedButMarked = await db.execute(sql`
        select s.sheet_id, s.flag_reason, n.version from ${sheets} s
          join ${marks} m on m.sheet_id = s.sheet_id
          join ${normalisations} n on n.version = m.norm_version and n.created_at > s.flagged_at
         where s.status = 'flagged' limit 50`);
      res.json({
        ok: untraceable.rows.length === 0 && doubleScored.rows.length === 0 && flaggedButMarked.rows.length === 0,
        flaggedNotScored: { flaggedSheetsInLaterNormalisations: flaggedButMarked.rows },
        latestNormVersion: latest?.version ?? null,
        invariant5: { untraceableMarks: untraceable.rows },
        neverScoredTwice: { duplicates: doubleScored.rows },
        coverage: { sheetsMissingFromLatestNormalisation: notInLatest.rows, awaitingReview: review?.n ?? 0 },
      });
    });
  },
});
