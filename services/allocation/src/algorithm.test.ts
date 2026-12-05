// Scenario 2 at full scale: allocation for 9 lakh applicants.
// "No centre is overfilled, every accessibility need is met, and running it
// again gives an identical result."
import { describe, expect, it } from 'vitest';
import { prng } from '@ph/shared';
import { allocate, type Candidate, type Seat } from './algorithm.ts';
import { DISTRICTS, generateCentres, SHIFTS } from './centres.ts';

function buildSeats(expected: number, seed = 42): Seat[] {
  const seats: Seat[] = [];
  let id = 1;
  for (const c of generateCentres(seed, expected)) {
    for (let shift = 1; shift <= SHIFTS; shift++) {
      for (let n = 1; n <= c.seatsPerShift; n++) {
        seats.push({ id: id++, centreId: c.id, district: c.district, shift, seatNo: n, groundFloor: n <= c.groundFloorSeats });
      }
    }
  }
  return seats;
}

function buildCandidates(n: number, seed = 7): Candidate[] {
  const r = prng(seed);
  let t = Date.parse('2026-09-01T00:00:00Z');
  return Array.from({ length: n }, (_, i) => {
    t += r.int(0, 5_000); // ties in time are allowed; application no breaks them
    const prefs = new Set<number>();
    while (prefs.size < 3) prefs.add(r.int(1, DISTRICTS));
    const scribe = r.chance(0.005);
    return {
      applicationId: r.uuid(),
      applicationNo: i + 1,
      appliedAtMs: t,
      prefs: [...prefs] as [number, number, number],
      needsGroundFloor: scribe || r.chance(0.02),
      needsScribe: scribe,
    };
  });
}

function shuffle<T>(xs: T[], seed: number): T[] {
  const r = prng(seed);
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r.next() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

/** Check invariants 2 and 3 plus the accessibility rules on a result. */
function checkInvariants(cands: Candidate[], seats: Seat[], result: ReturnType<typeof allocate>) {
  const seatById = new Map(seats.map((s) => [s.id, s]));
  const used = new Set<number>();
  const perCentreShift = new Map<string, number>();
  const candidateSeat = new Map<string, Seat>();
  const scribeSeat = new Map<string, Seat>();
  for (const a of result.assignments) {
    expect(used.has(a.seatId), `seat ${a.seatId} used twice`).toBe(false);
    used.add(a.seatId);
    const s = seatById.get(a.seatId)!;
    const key = `${s.centreId}/${s.shift}`;
    perCentreShift.set(key, (perCentreShift.get(key) ?? 0) + 1);
    const m = a.role === 'candidate' ? candidateSeat : scribeSeat;
    expect(m.has(a.applicationId), `${a.applicationId} has two ${a.role} seats`).toBe(false);
    m.set(a.applicationId, s);
  }
  // Invariant 2: never more candidates than seats in a centre+shift.
  const capacity = new Map<string, number>();
  for (const s of seats) capacity.set(`${s.centreId}/${s.shift}`, (capacity.get(`${s.centreId}/${s.shift}`) ?? 0) + 1);
  for (const [k, n] of perCentreShift) expect(n).toBeLessThanOrEqual(capacity.get(k)!);
  // Invariant 3: each candidate exactly one seat (nobody left out while capacity exists).
  const unalloc = new Set(result.unallocated.map((u) => u.applicationId));
  for (const c of cands) expect(candidateSeat.has(c.applicationId) !== unalloc.has(c.applicationId)).toBe(true);
  // Accessibility: ground floor, and the scribe sits in the same centre and shift.
  for (const c of cands) {
    const s = candidateSeat.get(c.applicationId);
    if (!s) continue;
    if (c.needsGroundFloor || c.needsScribe) expect(s.groundFloor).toBe(true);
    if (c.needsScribe) {
      const sc = scribeSeat.get(c.applicationId)!;
      expect(sc.groundFloor && sc.centreId === s.centreId && sc.shift === s.shift).toBe(true);
    }
  }
  return candidateSeat;
}

describe('allocation algorithm', () => {
  it('9 lakh applicants: no overfill, accessibility met, identical on re-run', () => {
    const N = 900_000;
    const seats = buildSeats(N);
    const cands = buildCandidates(N);

    const t0 = performance.now();
    const first = allocate(cands, seats);
    const ms = Math.round(performance.now() - t0);
    console.log(`allocated ${N} candidates over ${seats.length} seats in ${ms} ms; outside preference: ${first.outsidePreference}`);

    checkInvariants(cands, seats, first);
    expect(first.unallocated).toHaveLength(0); // capacity has 6% headroom

    // Same data, delivered in a different order: byte-identical result.
    const second = allocate(shuffle(cands, 1), shuffle(seats, 2));
    expect(second.inputHash).toBe(first.inputHash);
    expect(second.resultHash).toBe(first.resultHash);
  }, 180_000);

  it('is fair: among candidates whose first choice is the same district, an earlier applicant is never refused it while a later one gets it', () => {
    // Small, tight capacity so districts fill up.
    const seats = buildSeats(6_000, 3).filter((s) => s.district <= 3);
    const cands = buildCandidates(8_000, 9).map((c) => ({ ...c, prefs: [(c.applicationNo % 3) + 1, ((c.applicationNo + 1) % 3) + 1, ((c.applicationNo + 2) % 3) + 1] as [number, number, number] }));
    const result = allocate(cands, seats);
    checkInvariants(cands, seats, result);
    const rank = new Map(result.assignments.filter((a) => a.role === 'candidate').map((a) => [a.applicationId, a.prefRank]));
    for (const d of [1, 2, 3]) {
      const sameFirst = cands
        .filter((c) => c.prefs[0] === d && !c.needsGroundFloor && !c.needsScribe)
        .sort((a, b) => a.appliedAtMs - b.appliedAtMs || a.applicationNo - b.applicationNo);
      let refused = false;
      for (const c of sameFirst) {
        const gotFirst = rank.get(c.applicationId) === 1;
        if (refused) expect(gotFirst, `later applicant ${c.applicationNo} got district ${d} after an earlier one was refused`).toBe(false);
        if (!gotFirst) refused = true;
      }
    }
  });

  it('reports candidates it cannot seat instead of overfilling', () => {
    const seats = buildSeats(100, 5).filter((s) => s.centreId === 1 && s.shift === 1); // one centre, one shift
    const cands = buildCandidates(seats.length + 50, 11);
    const result = allocate(cands, seats);
    checkInvariants(cands, seats, result);
    expect(result.unallocated.length).toBeGreaterThan(0);
    expect(result.assignments.length).toBeLessThanOrEqual(seats.length);
  });
});
