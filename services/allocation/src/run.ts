// Executes one allocation run (called by the allocation worker).
//
// The whole result is written in ONE transaction: if the worker is killed
// halfway, nothing is half-written. BullMQ retries the job, and the run starts
// clean. Writing the run is idempotent: a run that is already 'completed' is
// skipped.
import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import { addManyToOutbox, addToOutbox, clock, Events, type Db, type Logger } from '@ph/shared';
import { allocate, planMoves, type Candidate, type Seat } from './algorithm.ts';
import { assignments, candidates, centres, inbox, outbox, runs, SCHEMA, seatMoves, seats, unallocated } from './schema.ts';

const CHUNK = 5_000;

export async function loadInputs(db: Pick<Db, 'select'>): Promise<{ cands: Candidate[]; seatList: Seat[] }> {
  const cRows = await db.select().from(candidates);
  const sRows = await db
    .select({ id: seats.id, centreId: seats.centreId, district: centres.district, shift: seats.shift, seatNo: seats.seatNo, groundFloor: seats.groundFloor })
    .from(seats)
    .innerJoin(centres, eq(centres.id, seats.centreId))
    .where(eq(centres.status, 'active'));
  const cands: Candidate[] = cRows.map((c) => ({
    applicationId: c.applicationId,
    applicationNo: c.applicationNo,
    appliedAtMs: c.appliedAt.getTime(),
    prefs: [c.district1, c.district2, c.district3],
    needsGroundFloor: c.needsGroundFloor,
    needsScribe: c.needsScribe,
  }));
  return { cands, seatList: sRows };
}

export async function executeRun(db: Db, runId: string, log: Logger): Promise<void> {
  const [run] = await db.select().from(runs).where(eq(runs.id, runId));
  if (!run) throw new Error(`run ${runId} not found`);
  if (run.status === 'completed') return;
  if (run.amendsRunId) return executeAmendment(db, runId, log);

  await db
    .update(runs)
    .set({ status: 'running', startedAt: clock.now(), attempts: run.attempts + 1, error: null })
    .where(eq(runs.id, runId));
  const t0 = performance.now();

  await db.transaction(async (tx) => {
    const [locked] = await tx.select().from(runs).where(eq(runs.id, runId)).for('update');
    if (!locked || locked.status === 'completed') return;

    const { cands, seatList } = await loadInputs(tx);
    const result = allocate(cands, seatList);
    log.info({ runId, candidates: cands.length, seats: seatList.length, ms: Math.round(performance.now() - t0) }, 'allocation computed');

    // Clean up leftovers from an earlier attempt that rolled back partway (defensive; normally empty).
    await tx.delete(assignments).where(eq(assignments.runId, runId));
    await tx.delete(unallocated).where(eq(unallocated.runId, runId));
    for (let i = 0; i < result.assignments.length; i += CHUNK) {
      await tx.insert(assignments).values(result.assignments.slice(i, i + CHUNK).map((a) => ({ runId, ...a })));
    }
    for (let i = 0; i < result.unallocated.length; i += CHUNK) {
      await tx.insert(unallocated).values(result.unallocated.slice(i, i + CHUNK).map((u) => ({ runId, ...u })));
    }

    const allocated = result.assignments.filter((a) => a.role === 'candidate').length;
    await tx
      .update(runs)
      .set({
        status: 'completed',
        inputHash: result.inputHash,
        resultHash: result.resultHash,
        candidates: cands.length,
        allocated,
        unallocated: result.unallocated.length,
        outsidePreference: result.outsidePreference,
        durationMs: Math.round(performance.now() - t0),
        completedAt: clock.now(),
      })
      .where(eq(runs.id, runId));

    if (locked.publish) {
      await tx.update(runs).set({ isCurrent: false }).where(and(eq(runs.isCurrent, true), ne(runs.id, runId)));
      await tx.update(runs).set({ isCurrent: true }).where(eq(runs.id, runId));
      await addToOutbox(
        tx,
        { outbox, inbox },
        Events.AllocationPublished.make({
          producer: SCHEMA,
          aggregateId: runId,
          payload: { runId, resultHash: result.resultHash, allocated, unallocated: result.unallocated.length },
        }),
      );
    }
  });
  // 9 lakh rows were just bulk-inserted. Refresh the planner's statistics now,
  // instead of waiting for autovacuum; with stale statistics the invariant
  // queries right after a run picked plans that took minutes.
  await db.execute(sql`analyze ${assignments}`);
  await db.execute(sql`analyze ${unallocated}`);
  log.info({ runId, ms: Math.round(performance.now() - t0) }, 'allocation run completed');
}

/**
 * Amendment run (scenario 3: a centre cancels). Copies the published run,
 * re-seats ONLY the cancelled centre's candidates (planMoves), records every
 * move, makes the amendment current and emits allocation.seat_changed per
 * moved candidate. All in ONE transaction. Published runs are never edited.
 */
export async function executeAmendment(db: Db, runId: string, log: Logger): Promise<void> {
  await db.update(runs).set({ status: 'running', startedAt: clock.now() }).where(eq(runs.id, runId));
  const t0 = performance.now();
  await db.transaction(async (tx) => {
    const [run] = await tx.select().from(runs).where(eq(runs.id, runId)).for('update');
    if (!run || run.status === 'completed') return;
    const src = run.amendsRunId!;
    const centreId = run.cancelledCentreId!;
    const reason = run.reason ?? 'centre cancelled';

    await tx.update(centres).set({ status: 'cancelled' }).where(eq(centres.id, centreId));
    // Copy every assignment that is NOT in the cancelled centre (server-side, fast).
    await tx.execute(sql`
      insert into ${assignments} (run_id, seat_id, application_id, role, pref_rank)
      select ${runId}, a.seat_id, a.application_id, a.role, a.pref_rank
        from ${assignments} a join ${seats} s on s.id = a.seat_id
       where a.run_id = ${src} and s.centre_id <> ${centreId}`);
    await tx.execute(sql`insert into ${unallocated} (run_id, application_id, reason) select ${runId}, application_id, reason from ${unallocated} where run_id = ${src}`);

    // Who has to move, and where they were.
    const affected = (await tx.execute(sql`
      select a.application_id, a.role, a.seat_id, s.shift, c.district,
             k.application_no, k.applied_at, k.district_1, k.district_2, k.district_3, k.needs_ground_floor, k.needs_scribe
        from ${assignments} a
        join ${seats} s on s.id = a.seat_id
        join ${centres} c on c.id = s.centre_id
        join ${candidates} k on k.application_id = a.application_id
       where a.run_id = ${src} and s.centre_id = ${centreId}`)).rows as any[];
    const movers = affected
      .filter((r) => r.role === 'candidate')
      .map((r) => ({
        applicationId: r.application_id as string,
        applicationNo: Number(r.application_no),
        appliedAtMs: new Date(r.applied_at).getTime(),
        prefs: [r.district_1, r.district_2, r.district_3] as [number, number, number],
        needsGroundFloor: r.needs_ground_floor as boolean,
        needsScribe: r.needs_scribe as boolean,
        district: r.district as number,
        shift: r.shift as number,
      }));

    // Free seats in active centres, after the copy.
    const free = (await tx.execute(sql`
      select s.id, s.centre_id as "centreId", c.district, s.shift, s.seat_no as "seatNo", s.ground_floor as "groundFloor"
        from ${seats} s join ${centres} c on c.id = s.centre_id
       where c.status = 'active'
         and not exists (select 1 from ${assignments} x where x.run_id = ${runId} and x.seat_id = s.id)`)).rows as unknown as Seat[];

    const moves = planMoves(movers, free);
    const fromSeat = new Map(affected.map((r) => [`${r.application_id}|${r.role}`, r.seat_id as number]));
    const placed = moves.filter((m) => m.seatId !== null);
    for (let i = 0; i < placed.length; i += 5_000) {
      await tx.insert(assignments).values(placed.slice(i, i + 5_000).map((m) => ({ runId, seatId: m.seatId!, applicationId: m.applicationId, role: m.role, prefRank: 0 })));
    }
    const unplaced = moves.filter((m) => m.seatId === null && m.role === 'candidate');
    if (unplaced.length) await tx.insert(unallocated).values(unplaced.map((m) => ({ runId, applicationId: m.applicationId, reason: 'no_capacity' })));
    await tx.insert(seatMoves).values(moves.map((m) => ({ runId, applicationId: m.applicationId, role: m.role, fromSeatId: fromSeat.get(`${m.applicationId}|${m.role}`) ?? 0, toSeatId: m.seatId, reason })));

    // Details of the new seats, for the events (admit cards reissue from them).
    const seatInfo = [];
    const placedIds = placed.map((m) => m.seatId!);
    for (let i = 0; i < placedIds.length; i += 5_000) {
      seatInfo.push(
        ...(await tx
          .select({ id: seats.id, centre_id: seats.centreId, name: centres.name, district: centres.district, shift: seats.shift, seat_no: seats.seatNo })
          .from(seats)
          .innerJoin(centres, eq(centres.id, seats.centreId))
          .where(inArray(seats.id, placedIds.slice(i, i + 5_000)))),
      );
    }
    const byId = new Map(seatInfo.map((r) => [r.id, r]));
    const appNo = new Map(movers.map((m) => [m.applicationId, m.applicationNo]));
    const events = placed
      .filter((m) => m.role === 'candidate')
      .map((m) => {
        const t = byId.get(m.seatId!)!;
        return Events.SeatChanged.make({
          producer: SCHEMA,
          aggregateId: m.applicationId,
          payload: { runId, amendsRunId: src, applicationId: m.applicationId, applicationNo: appNo.get(m.applicationId)!, centreId: t.centre_id, centreName: t.name, district: t.district, shift: t.shift, seatNo: t.seat_no, fromCentreId: centreId, reason },
        });
      });
    await addManyToOutbox(tx, { outbox, inbox }, events);

    const [{ allocated }] = (await tx.execute(sql`select count(*)::int as allocated from ${assignments} where run_id = ${runId} and role = 'candidate'`)).rows as [{ allocated: number }];
    await tx.update(runs).set({ isCurrent: false }).where(and(eq(runs.isCurrent, true), ne(runs.id, runId)));
    await tx
      .update(runs)
      .set({ status: 'completed', isCurrent: true, allocated, unallocated: unplaced.length, candidates: movers.length, durationMs: Math.round(performance.now() - t0), completedAt: clock.now() })
      .where(eq(runs.id, runId));
    log.info({ runId, centreId, moved: placed.filter((m) => m.role === 'candidate').length, unplaced: unplaced.length }, 'centre cancelled: amendment run completed');
  });
  await db.execute(sql`analyze ${assignments}`);
}
