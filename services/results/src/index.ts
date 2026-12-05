// Results service (BUILDER): turns a normalisation version into a numbered
// result revision, scheduled for an announced minute. Lookups are served by
// the separate results-api process (src/api.ts) from the Redis read model.
//
//  POST /admin/publications   readiness gate (invariant 6) -> revision N -> build job
//  POST /admin/read-model/rebuild   rewrite Redis from Postgres (rebuildable)
//  POST /admin/clock          move the platform clock (test the publication minute)
import { fileURLToPath } from 'node:url';
import { and, asc, desc, eq, gt, sql } from 'drizzle-orm';
import { z } from 'zod';
import { clock, createQueue, createWorker, env, every, HttpError, runService, setPlatformTime } from '@ph/shared';
import { buildRevision, publishReadModel, rebuildRevision } from './build.ts';
import { deliverDue, seedDepartments } from './departments.ts';
import { metaKey, revKey, SCHEDULE } from './readmodel.ts';
import { departments, deptNotifications, entries, inbox, outbox, revisions, SCHEMA, selections } from './schema.ts';

const tables = { outbox, inbox };
const QUEUE = 'results';
const SCORING = env('SCORING_URL');
const APPLICATIONS = env('APPLICATIONS_URL');
const queue = createQueue<{ revision: number }>(QUEUE, env('REDIS_URL'));

async function getJson<T>(url: string): Promise<{ status: number; body: T }> {
  const r = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  return { status: r.status, body: (await r.json()) as T };
}

await runService({
  name: SCHEMA,
  tables,
  migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  background: ({ db, redis, log }) => {
    const deps = { db, redis, log, scoringUrl: SCORING, applicationsUrl: APPLICATIONS };
    const w = createWorker<{ revision: number }>(
      QUEUE,
      env('REDIS_URL'),
      async (job) => {
        try {
          return await buildRevision(deps, job.data.revision);
        } catch (err) {
          // Keep the reason visible on the revision while BullMQ retries it.
          await db.update(revisions).set({ error: String((err as Error).cause ?? (err as Error).message).slice(0, 2_000) }).where(eq(revisions.revision, job.data.revision));
          throw err;
        }
      },
      { concurrency: 1, lockDurationMs: 120_000, log },
    );
    void seedDepartments(db).catch((err) => log.error({ err }, 'department seed failed'));
    return [
      // Department notices: deliver what is due (retries back off on the platform clock).
      every(2_000, log, 'department delivery', () => deliverDue(db, log)),
      // Make sure every ready revision is in the read model (e.g. Redis was wiped,
      // or the builder died between the DB commit and the Redis write).
      every(60_000, log, 'read-model check', async () => {
        // A revision still 'building' with no live job (e.g. retries ran out) is re-queued.
        const building = await db.select({ revision: revisions.revision }).from(revisions).where(eq(revisions.status, 'building'));
        for (const b of building) {
          const job = await queue.queue.getJob(`revision-${b.revision}`);
          const state = job ? await job.getState() : 'missing';
          if (state === 'failed' || state === 'completed' || state === 'missing') {
            if (job) await job.remove();
            await queue.add('build', { revision: b.revision }, { jobId: `revision-${b.revision}`, attempts: 5 });
            log.warn({ revision: b.revision, state }, 're-queued a stuck revision build');
          }
        }
        const ready = await db.select({ revision: revisions.revision, entries: revisions.entries }).from(revisions).where(eq(revisions.status, 'ready'));
        for (const r of ready) {
          const scheduled = await redis.zscore(SCHEDULE, String(r.revision));
          const n = await redis.hlen(revKey(r.revision));
          if (scheduled === null || n !== r.entries) {
            log.warn({ revision: r.revision }, 'read model missing or incomplete; rewriting');
            await publishReadModel({ db, redis }, r.revision);
          }
        }
      }),
      () => w.close(),
    ];
  },
  routes: (app, { db, redis, log }) => {
    app.post('/admin/publications', async (req, res) => {
      const b = z
        .object({ normVersion: z.number().int().optional(), publishAt: z.iso.datetime(), reason: z.string().min(1) })
        .parse(req.body);
      let normVersion = b.normVersion;
      if (!normVersion) {
        const latest = await getJson<{ version: number }>(`${SCORING}/normalisations/latest`);
        if (latest.status !== 200) throw new HttpError(409, 'no normalisation exists yet');
        normVersion = latest.body.version;
      }
      // Invariant 6: refuse unless every sheet is scored against the FINAL key.
      const gate = await getJson<{ ready: boolean; reasons: string[] }>(`${SCORING}/normalisations/${normVersion}/readiness`);
      if (gate.status !== 200 || !gate.body.ready) {
        return void res.status(409).json({ error: 'not ready to publish', reasons: gate.body.reasons ?? [] });
      }
      const [rev] = await db
        .insert(revisions)
        .values({ normVersion, publishAt: new Date(b.publishAt), reason: b.reason, status: 'building', gate: gate.body, createdAt: clock.now() })
        .returning();
      await queue.add('build', { revision: rev!.revision }, { jobId: `revision-${rev!.revision}`, attempts: 5 });
      res.status(202).json({ revision: rev!.revision, normVersion, publishAt: b.publishAt });
    });

    app.get('/admin/publications', async (_req, res) => {
      res.json(await db.select().from(revisions).orderBy(desc(revisions.revision)).limit(20));
    });
    app.get('/admin/publications/:revision', async (req, res) => {
      const [r] = await db.select().from(revisions).where(eq(revisions.revision, z.coerce.number().int().parse(req.params.revision)));
      if (!r) throw new HttpError(404, 'no such revision');
      res.json(r);
    });

    // Roll numbers of a revision, keyset-paged (notifications read recipients by reference).
    app.get('/admin/publications/:revision/entries', async (req, res) => {
      const revision = z.coerce.number().int().parse(req.params.revision);
      const q = z.object({ after: z.coerce.number().int().optional(), limit: z.coerce.number().int().min(1).max(10_000).default(5_000) }).parse(req.query);
      const rows = await db
        .select({ applicationNo: entries.applicationNo, rank: entries.rank })
        .from(entries)
        .where(and(eq(entries.revision, revision), q.after !== undefined ? gt(entries.applicationNo, q.after) : undefined))
        .orderBy(asc(entries.applicationNo))
        .limit(q.limit);
      res.json({ items: rows, next: rows.length === q.limit ? rows[rows.length - 1]!.applicationNo : null });
    });

    // The merit list of a revision in rank order (departments; no personal details).
    app.get('/admin/publications/:revision/merit', async (req, res) => {
      const revision = z.coerce.number().int().parse(req.params.revision);
      const q = z.object({ offset: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(1_000).default(100) }).parse(req.query);
      const rows = await db
        .select({ rank: entries.rank, applicationNo: entries.applicationNo, normalisedC: entries.normalisedC, rawQ: entries.rawQ, shift: entries.shift, prevRank: entries.prevRank })
        .from(entries)
        .where(eq(entries.revision, revision))
        .orderBy(asc(entries.rank))
        .offset(q.offset)
        .limit(q.limit);
      res.json(rows.map((r) => ({ rank: r.rank, applicationNo: r.applicationNo, normalised: r.normalisedC / 100, raw: r.rawQ / 4, shift: r.shift, previousRank: r.prevRank })));
    });

    // ----- departments -----
    app.get('/admin/departments', async (_req, res) => {
      const ds = await db.select().from(departments).orderBy(asc(departments.id));
      const st = await db.select({ departmentId: deptNotifications.departmentId, status: deptNotifications.status, n: sql<number>`count(*)::int` }).from(deptNotifications).groupBy(deptNotifications.departmentId, deptNotifications.status);
      res.json(ds.map(({ secret: _s, ...d }) => ({ ...d, notices: Object.fromEntries(st.filter((x) => x.departmentId === d.id).map((x) => [x.status, x.n])) })));
    });
    app.get('/admin/departments/:id/notifications', async (req, res) => {
      const id = z.coerce.number().int().parse(req.params.id);
      res.json(await db.select({ id: deptNotifications.id, revision: deptNotifications.revision, seq: deptNotifications.seq, status: deptNotifications.status, attempts: deptNotifications.attempts, nextAttemptAt: deptNotifications.nextAttemptAt, lastError: deptNotifications.lastError, deliveredAt: deptNotifications.deliveredAt }).from(deptNotifications).where(eq(deptNotifications.departmentId, id)).orderBy(asc(deptNotifications.seq)));
    });
    app.get('/departments/:id/selections', async (req, res) => {
      const id = z.coerce.number().int().parse(req.params.id);
      const { revision } = z.object({ revision: z.coerce.number().int() }).parse(req.query);
      res.json(await db.select().from(selections).where(and(eq(selections.revision, revision), eq(selections.departmentId, id))).orderBy(asc(selections.rank)));
    });

    // A sample of roll numbers from a revision (the load test uses it).
    app.get('/admin/publications/:revision/sample', async (req, res) => {
      const revision = z.coerce.number().int().parse(req.params.revision);
      const n = z.coerce.number().int().min(1).max(20_000).default(2_000).parse(req.query.n);
      const rows = await db.select({ applicationNo: entries.applicationNo }).from(entries).where(eq(entries.revision, revision)).orderBy(sql`random()`).limit(n);
      res.json(rows.map((r) => r.applicationNo));
    });

    // Scenario 18 (fault injection): the merit list of a revision is LOST, in
    // Postgres and in the read model. Operator-only, like every /admin path.
    app.post('/admin/publications/:revision/delete-merit', async (req, res) => {
      const revision = z.coerce.number().int().parse(req.params.revision);
      const del = await db.delete(entries).where(eq(entries.revision, revision)).returning({ n: entries.applicationNo });
      await redis.del(revKey(revision), metaKey(revision));
      await redis.zrem(SCHEDULE, String(revision));
      res.json({ revision, deletedEntries: del.length });
    });
    // Rebuild a revision's merit list from history and prove it matches what was published.
    app.post('/admin/publications/:revision/rebuild', async (req, res) => {
      res.json(await rebuildRevision({ db, redis, log, scoringUrl: SCORING, applicationsUrl: APPLICATIONS }, z.coerce.number().int().parse(req.params.revision)));
    });

    app.post('/admin/read-model/rebuild', async (_req, res) => {
      const ready = await db.select({ revision: revisions.revision }).from(revisions).where(eq(revisions.status, 'ready'));
      await redis.del(SCHEDULE);
      for (const r of ready) await publishReadModel({ db, redis }, r.revision);
      res.json({ rebuilt: ready.map((r) => r.revision) });
    });

    app.get('/admin/clock', (_req, res) => {
      res.json({ now: clock.now().toISOString(), offsetMs: clock.getOffsetMs() });
    });
    app.post('/admin/clock', async (req, res) => {
      const { now } = z.object({ now: z.iso.datetime().nullable() }).parse(req.body);
      res.json({ offsetMs: await setPlatformTime(redis, now ? new Date(now) : null) });
    });

    /** Invariants 6 and 7 plus read-model consistency. */
    app.get('/admin/invariants', async (_req, res) => {
      const all = await db.select().from(revisions).orderBy(revisions.revision);
      const notGated = all.filter((r) => !(r.gate as { ready?: boolean }).ready).map((r) => r.revision);
      const noReason = all.filter((r) => !r.reason.trim()).map((r) => r.revision);
      const readModel = [];
      for (const r of all.filter((x) => x.status === 'ready')) {
        const n = await redis.hlen(revKey(r.revision));
        const scheduled = await redis.zscore(SCHEDULE, String(r.revision));
        if (n !== r.entries || scheduled === null) readModel.push({ revision: r.revision, entries: r.entries, inRedis: n, scheduled: scheduled !== null });
      }
      const [dupe] = await db.select({ n: sql<number>`count(*)::int` }).from(sql`(select revision, rank from ${entries} group by 1, 2 having count(*) > 1) x`);
      res.json({
        ok: notGated.length === 0 && noReason.length === 0 && readModel.length === 0 && (dupe?.n ?? 0) === 0,
        invariant6: { publishedWithoutPassingGate: notGated },
        invariant7: { revisions: all.map((r) => ({ revision: r.revision, reason: r.reason, publishAt: r.publishAt, status: r.status, changedFromPrevious: r.changedFromPrevious })), withoutReason: noReason },
        readModel: { inconsistent: readModel },
        ranks: { duplicateRanks: dupe?.n ?? 0 },
      });
    });
  },
});
