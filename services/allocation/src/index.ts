// Allocation service: owns centres, seats, the candidate list and allocation
// runs. The heavy work runs in the allocation WORKER (workers/allocation),
// fed by the BullMQ queue `allocation`.
//
//  applications.confirmed      -> candidates (local copy)
//  POST /allocation/runs       -> queue a run (job id = run id, so no duplicates)
//  worker completes a run      -> allocation.published (if publish=true)
//  GET  .../assignments        -> paged seat list (admit cards read this by reference)
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { and, asc, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { clock, createQueue, env, every, Events, HttpError, runService, streamFor } from '@ph/shared';
import { generateCentres, SHIFTS } from './centres.ts';
import { assignments, candidates, centres, inbox, outbox, runs, SCHEMA, seatMoves, seats, unallocated } from './schema.ts';

export const ALLOCATION_QUEUE = 'allocation';
const tables = { outbox, inbox };
const queue = createQueue<{ runId: string }>(ALLOCATION_QUEUE, env('REDIS_URL'));

await runService({
  name: SCHEMA,
  tables,
  migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  subscribe: [streamFor('applications')],
  handlers: () => ({
    [Events.ApplicationConfirmed.type]: async (tx, e) => {
      if (!Events.ApplicationConfirmed.is(e)) return;
      const p = e.payload;
      await tx
        .insert(candidates)
        .values({
          applicationId: p.applicationId,
          applicationNo: p.applicationNo,
          appliedAt: new Date(p.appliedAt),
          dob: p.dob,
          district1: p.districtPrefs[0]!,
          district2: p.districtPrefs[1]!,
          district3: p.districtPrefs[2]!,
          needsGroundFloor: p.needsGroundFloor,
          needsScribe: p.needsScribe,
        })
        .onConflictDoNothing();
    },
  }),
  background: ({ db, log }) => [
    // A run left queued/running whose job finished or failed (e.g. retries ran out,
    // or a worker died before its lock expired twice) is re-queued. Runs commit in
    // one transaction, so a re-run starts clean.
    every(60_000, log, 'allocation run sweeper', async () => {
      const open = await db.select({ id: runs.id }).from(runs).where(inArray(runs.status, ['queued', 'running']));
      for (const r of open) {
        const job = await queue.queue.getJob(r.id);
        const state = job ? await job.getState() : 'missing';
        if (state === 'failed' || state === 'completed' || state === 'missing') {
          if (job) await job.remove();
          await queue.add('run', { runId: r.id }, { jobId: r.id, attempts: 3 });
          log.warn({ runId: r.id, state }, 're-queued a stuck allocation run');
        }
      }
    }),
  ],
  routes: (app, { db, log }) => {
    // ----- runs -----
    app.post('/allocation/runs', async (req, res) => {
      const { publish } = z.object({ publish: z.boolean().default(true) }).parse(req.body ?? {});
      const id = randomUUID();
      await db.insert(runs).values({ id, status: 'queued', publish, requestedAt: clock.now() });
      // jobId = run id: queueing the same run twice is a no-op.
      await queue.add('run', { runId: id }, { jobId: id, attempts: 3 });
      res.status(202).json({ runId: id, status: 'queued' });
    });

    app.get('/allocation/runs', async (_req, res) => {
      res.json(await db.select().from(runs).orderBy(desc(runs.requestedAt)).limit(50));
    });

    app.get('/allocation/runs/:id', async (req, res) => {
      const [run] = await db.select().from(runs).where(eq(runs.id, z.uuid().parse(req.params.id)));
      if (!run) throw new HttpError(404, 'run not found');
      res.json(run);
    });

    // Paged list of a run's seats, ordered by application id (keyset paging).
    app.get('/allocation/runs/:id/assignments', async (req, res) => {
      const runId = z.uuid().parse(req.params.id);
      const { after, limit, centreId } = z
        .object({ after: z.uuid().optional(), limit: z.coerce.number().int().min(1).max(5_000).default(1_000), centreId: z.coerce.number().int().optional() })
        .parse(req.query);
      const rows = await db
        .select({
          applicationId: assignments.applicationId,
          role: assignments.role,
          prefRank: assignments.prefRank,
          centreId: seats.centreId,
          district: centres.district,
          centreName: centres.name,
          shift: seats.shift,
          seatNo: seats.seatNo,
          groundFloor: seats.groundFloor,
        })
        .from(assignments)
        .innerJoin(seats, eq(seats.id, assignments.seatId))
        .innerJoin(centres, eq(centres.id, seats.centreId))
        .where(and(eq(assignments.runId, runId), eq(assignments.role, 'candidate'), after ? gt(assignments.applicationId, after) : undefined, centreId ? eq(seats.centreId, centreId) : undefined))
        .orderBy(asc(assignments.applicationId))
        .limit(limit);
      res.json({ items: rows, next: rows.length === limit ? rows[rows.length - 1]!.applicationId : null });
    });

    // A candidate's seat in the current (published) run.
    app.get('/allocation/candidates/:applicationId', async (req, res) => {
      const applicationId = z.uuid().parse(req.params.applicationId);
      const [row] = await db
        .select({ runId: runs.id, role: assignments.role, centreId: seats.centreId, centreName: centres.name, district: centres.district, shift: seats.shift, seatNo: seats.seatNo, groundFloor: seats.groundFloor, prefRank: assignments.prefRank })
        .from(assignments)
        .innerJoin(runs, and(eq(runs.id, assignments.runId), eq(runs.isCurrent, true)))
        .innerJoin(seats, eq(seats.id, assignments.seatId))
        .innerJoin(centres, eq(centres.id, seats.centreId))
        .where(and(eq(assignments.applicationId, applicationId), eq(assignments.role, 'candidate')));
      if (!row) throw new HttpError(404, 'no seat for this candidate in the published allocation');
      res.json(row);
    });

    // ----- a centre cancels (scenario 3): an amendment run moves only its candidates -----
    app.post('/admin/centres/:id/cancel', async (req, res) => {
      const centreId = z.coerce.number().int().parse(req.params.id);
      const { reason } = z.object({ reason: z.string().min(1).default('centre cancelled') }).parse(req.body ?? {});
      const [cur] = await db.select().from(runs).where(eq(runs.isCurrent, true));
      if (!cur) throw new HttpError(409, 'no published allocation to amend');
      const [centre] = await db.select().from(centres).where(eq(centres.id, centreId));
      if (!centre) throw new HttpError(404, 'centre not found');
      if (centre.status === 'cancelled') throw new HttpError(409, 'centre already cancelled');
      const id = randomUUID();
      await db.insert(runs).values({ id, status: 'queued', publish: true, requestedAt: clock.now(), amendsRunId: cur.id, cancelledCentreId: centreId, reason });
      await queue.add('run', { runId: id }, { jobId: id, attempts: 3 });
      res.status(202).json({ runId: id, amends: cur.id, centreId });
    });

    app.get('/admin/runs/:id/moves', async (req, res) => {
      const id = z.uuid().parse(req.params.id);
      const rows = await db.select().from(seatMoves).where(eq(seatMoves.runId, id));
      res.json({ moves: rows.length, unplaced: rows.filter((r) => r.toSeatId === null).length, items: rows.slice(0, 2_000) });
    });

    // ----- invariants 2 and 3 for a run (default: latest completed) -----
    app.get('/admin/invariants', async (req, res) => {
      const q = z.object({ runId: z.uuid().optional() }).parse(req.query);
      const [run] = q.runId
        ? await db.select().from(runs).where(eq(runs.id, q.runId))
        : await db.select().from(runs).where(eq(runs.status, 'completed')).orderBy(desc(runs.completedAt)).limit(1);
      if (!run) throw new HttpError(404, 'no completed run');
      const id = run.id;
      const overfilled = await db.execute(sql`
        select s.centre_id, s.shift, count(*)::int as used, c.seats_per_shift
          from ${assignments} a join ${seats} s on s.id = a.seat_id join ${centres} c on c.id = s.centre_id
         where a.run_id = ${id}
         group by s.centre_id, s.shift, c.seats_per_shift
        having count(*) > c.seats_per_shift`);
      const seatShared = await db.execute(sql`
        select seat_id from ${assignments} where run_id = ${id} group by seat_id having count(*) > 1`);
      const notExactlyOne = await db.execute(sql`
        select application_id from ${assignments} where run_id = ${id} and role = 'candidate'
         group by application_id having count(*) <> 1`);
      const accessibilityBroken = await db.execute(sql`
        select a.application_id from ${assignments} a
          join ${candidates} k on k.application_id = a.application_id
          join ${seats} s on s.id = a.seat_id
         where a.run_id = ${id} and (k.needs_ground_floor or k.needs_scribe) and not s.ground_floor`);
      const scribeMissing = await db.execute(sql`
        select k.application_id from ${candidates} k
          join ${assignments} a on a.application_id = k.application_id and a.run_id = ${id} and a.role = 'candidate'
          join ${seats} s on s.id = a.seat_id
         where k.needs_scribe and not exists (
           select 1 from ${assignments} b join ${seats} t on t.id = b.seat_id
            where b.run_id = ${id} and b.application_id = k.application_id and b.role = 'scribe'
              and t.centre_id = s.centre_id and t.shift = s.shift)`);
      const [unalloc] = await db.select({ n: sql<number>`count(*)::int` }).from(unallocated).where(eq(unallocated.runId, id));
      // Amendment runs: nobody outside the cancelled centre may have moved.
      const othersMoved = run.amendsRunId
        ? await db.execute(sql`
            select o.application_id from ${assignments} o
              join ${seats} os on os.id = o.seat_id
              join ${assignments} n on n.application_id = o.application_id and n.role = o.role and n.run_id = ${id}
             where o.run_id = ${run.amendsRunId} and os.centre_id <> ${run.cancelledCentreId} and n.seat_id <> o.seat_id
             limit 50`)
        : { rows: [] };
      const inCancelled = run.amendsRunId
        ? await db.execute(sql`select a.application_id from ${assignments} a join ${seats} s on s.id = a.seat_id where a.run_id = ${id} and s.centre_id = ${run.cancelledCentreId} limit 50`)
        : { rows: [] };
      const ok = [overfilled, seatShared, notExactlyOne, accessibilityBroken, scribeMissing, othersMoved, inCancelled].every((r) => r.rows.length === 0);
      res.json({
        ok,
        runId: id,
        resultHash: run.resultHash,
        counts: { candidates: run.candidates, allocated: run.allocated, unallocated: unalloc?.n ?? 0, outsidePreference: run.outsidePreference },
        invariant2: { overfilledCentreShifts: overfilled.rows, seatsUsedTwice: seatShared.rows },
        invariant3: { candidatesWithoutExactlyOneSeat: notExactlyOne.rows },
        accessibility: { notOnGroundFloor: accessibilityBroken.rows, scribeSeatMissing: scribeMissing.rows },
        ...(run.amendsRunId ? { amendment: { amendsRunId: run.amendsRunId, cancelledCentreId: run.cancelledCentreId, othersMoved: othersMoved.rows, stillInCancelledCentre: inCancelled.rows } } : {}),
      });
    });

    // ----- centres (demo data) -----
    app.post('/admin/seed-centres', async (req, res) => {
      const { seed, expectedCandidates } = z.object({ seed: z.number().int().default(42), expectedCandidates: z.number().int().min(1).default(900_000) }).parse(req.body ?? {});
      const [existing] = await db.select({ n: sql<number>`count(*)::int` }).from(runs);
      if ((existing?.n ?? 0) > 0) throw new HttpError(409, 'centres cannot be regenerated after allocation runs exist');
      const specs = generateCentres(seed, expectedCandidates);
      await db.transaction(async (tx) => {
        await tx.delete(seats);
        await tx.delete(centres);
        await tx.insert(centres).values(specs);
        let batch: (typeof seats.$inferInsert)[] = [];
        for (const c of specs) {
          for (let shift = 1; shift <= SHIFTS; shift++) {
            for (let n = 1; n <= c.seatsPerShift; n++) {
              batch.push({ centreId: c.id, shift, seatNo: n, groundFloor: n <= c.groundFloorSeats });
              if (batch.length === 10_000) {
                await tx.insert(seats).values(batch);
                batch = [];
              }
            }
          }
        }
        if (batch.length) await tx.insert(seats).values(batch);
      });
      const total = specs.reduce((n, c) => n + c.seatsPerShift * SHIFTS, 0);
      log.info({ centres: specs.length, seats: total }, 'centres seeded');
      res.json({ centres: specs.length, seats: total });
    });

    app.get('/allocation/centres', async (_req, res) => {
      res.json(await db.select().from(centres).orderBy(asc(centres.id)));
    });

    app.get('/allocation/stats', async (_req, res) => {
      const [c] = await db.select({ n: sql<number>`count(*)::int` }).from(candidates);
      const [s] = await db.select({ n: sql<number>`count(*)::int` }).from(seats);
      res.json({ candidates: c?.n ?? 0, seats: s?.n ?? 0 });
    });
  },
});
