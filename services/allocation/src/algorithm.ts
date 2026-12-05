// The allocation algorithm: a PURE function (no DB, no clock, no randomness).
// The same candidates + seats always give the same assignments, so a re-run
// on the same data is identical (invariant 3) and can be proven by hash.
//
// Rules (docs/business-logic.md §2):
//  - Candidates are processed in order of (application time, application no).
//  - Pass 1: candidates with accessibility needs get GROUND-FLOOR seats first.
//    A candidate with a scribe needs 2 ground-floor seats in the same centre
//    and shift (assumption A4).
//  - Pass 2: everyone else, by district preference 1 -> 2 -> 3, using normal
//    seats first, then any ground-floor seats left in that district.
//  - If all 3 preferred districts are full, the candidate gets the first free
//    seat in the lowest-numbered other district (prefRank 0, reported), so
//    everyone gets a seat while total capacity allows (assumption A7).
//  - Within a district, seats fill centre by centre (by id), shift 1 -> 3,
//    seat number ascending.
// Capacity is respected by construction: each seat is handed out at most once.
import { createHash } from 'node:crypto';

export type Seat = { id: number; centreId: number; district: number; shift: number; seatNo: number; groundFloor: boolean };
export type Candidate = {
  applicationId: string;
  applicationNo: number;
  appliedAtMs: number;
  prefs: [number, number, number];
  needsGroundFloor: boolean;
  needsScribe: boolean;
};
export type Assignment = { applicationId: string; seatId: number; role: 'candidate' | 'scribe'; prefRank: number };
export type Unallocated = { applicationId: string; reason: 'no_accessible_seat' | 'no_capacity' };
export type AllocationResult = {
  assignments: Assignment[];
  unallocated: Unallocated[];
  inputHash: string;
  resultHash: string;
  outsidePreference: number;
};

/** Seats of one (centre, shift, floor), handed out in seat order. */
class Pool {
  next = 0;
  constructor(readonly seats: Seat[]) {}
  get remaining() {
    return this.seats.length - this.next;
  }
  take(k: number): Seat[] {
    const out = this.seats.slice(this.next, this.next + k);
    this.next += k;
    return out;
  }
}

/** The pools of one district for one floor type, in fill order. */
class PoolList {
  private first = 0; // pools before this index are empty
  constructor(readonly pools: Pool[]) {}
  /** k seats from the same pool (same centre and shift), or null. */
  take(k: number): Seat[] | null {
    while (this.first < this.pools.length && this.pools[this.first]!.remaining === 0) this.first++;
    for (let i = this.first; i < this.pools.length; i++) {
      if (this.pools[i]!.remaining >= k) return this.pools[i]!.take(k);
    }
    return null;
  }
}

const byCandidateOrder = (a: Candidate, b: Candidate) => a.appliedAtMs - b.appliedAtMs || a.applicationNo - b.applicationNo;
const bySeatOrder = (a: Seat, b: Seat) =>
  a.district - b.district || a.centreId - b.centreId || a.shift - b.shift || Number(a.groundFloor) - Number(b.groundFloor) || a.seatNo - b.seatNo;

export function allocate(candidatesIn: Candidate[], seatsIn: Seat[]): AllocationResult {
  // Sort copies: the result never depends on the order the input arrived in.
  const cands = [...candidatesIn].sort(byCandidateOrder);
  const seats = [...seatsIn].sort(bySeatOrder);

  const inputHash = hashLines([
    ...cands.map((c) => `c|${c.applicationId}|${c.applicationNo}|${c.appliedAtMs}|${c.prefs.join(',')}|${+c.needsGroundFloor}|${+c.needsScribe}`),
    ...seats.map((s) => `s|${s.id}|${s.centreId}|${s.district}|${s.shift}|${s.seatNo}|${+s.groundFloor}`),
  ]);

  // Build pools: district -> floor -> [(centre, shift) pools in fill order].
  const ground = new Map<number, Pool[]>();
  const normal = new Map<number, Pool[]>();
  let current: Seat[] = [];
  const flush = () => {
    if (current.length === 0) return;
    const s0 = current[0]!;
    const m = s0.groundFloor ? ground : normal;
    if (!m.has(s0.district)) m.set(s0.district, []);
    m.get(s0.district)!.push(new Pool(current));
    current = [];
  };
  for (const s of seats) {
    const prev = current[0];
    if (prev && (prev.centreId !== s.centreId || prev.shift !== s.shift || prev.groundFloor !== s.groundFloor)) flush();
    current.push(s);
  }
  flush();

  const districts = [...new Set(seats.map((s) => s.district))].sort((a, b) => a - b);
  const groundLists = new Map(districts.map((d) => [d, new PoolList(ground.get(d) ?? [])]));
  const normalLists = new Map(districts.map((d) => [d, new PoolList(normal.get(d) ?? [])]));

  const assignments: Assignment[] = [];
  const unallocatedOut: Unallocated[] = [];
  let outsidePreference = 0;

  // Districts in the order this candidate should try them, with the rank.
  const tryOrder = (c: Candidate): Array<[district: number, rank: number]> => [
    ...c.prefs.map((d, i) => [d, i + 1] as [number, number]),
    ...districts.filter((d) => !c.prefs.includes(d)).map((d) => [d, 0] as [number, number]),
  ];

  const place = (c: Candidate, got: Seat[], rank: number) => {
    assignments.push({ applicationId: c.applicationId, seatId: got[0]!.id, role: 'candidate', prefRank: rank });
    if (got[1]) assignments.push({ applicationId: c.applicationId, seatId: got[1].id, role: 'scribe', prefRank: rank });
    if (rank === 0) outsidePreference++;
  };

  // Pass 1: accessibility needs, ground floor only.
  for (const c of cands) {
    if (!c.needsGroundFloor && !c.needsScribe) continue;
    const k = c.needsScribe ? 2 : 1;
    let done = false;
    for (const [d, rank] of tryOrder(c)) {
      const got = groundLists.get(d)?.take(k);
      if (got) {
        place(c, got, rank);
        done = true;
        break;
      }
    }
    if (!done) unallocatedOut.push({ applicationId: c.applicationId, reason: 'no_accessible_seat' });
  }

  // Pass 2: everyone else. Normal seats first, then leftover ground-floor seats.
  for (const c of cands) {
    if (c.needsGroundFloor || c.needsScribe) continue;
    let done = false;
    for (const [d, rank] of tryOrder(c)) {
      const got = normalLists.get(d)?.take(1) ?? groundLists.get(d)?.take(1);
      if (got) {
        place(c, got, rank);
        done = true;
        break;
      }
    }
    if (!done) unallocatedOut.push({ applicationId: c.applicationId, reason: 'no_capacity' });
  }

  const resultHash = hashLines(
    [...assignments.map((a) => `a|${a.applicationId}|${a.role}|${a.seatId}|${a.prefRank}`), ...unallocatedOut.map((u) => `u|${u.applicationId}|${u.reason}`)].sort(),
  );
  return { assignments, unallocated: unallocatedOut, inputHash, resultHash, outsidePreference };
}

function hashLines(lines: string[]): string {
  const h = createHash('sha256');
  for (const l of lines) h.update(l).update('\n');
  return h.digest('hex');
}

// ---------------------------------------------------------------------------
// Centre cancellation (scenario 3): re-seat ONLY the cancelled centre's
// candidates into free seats, without touching anyone else. Pure and
// deterministic like allocate().
// Order of preference for each moved candidate (application time order):
//   1. same district, same shift      (exam time unchanged)
//   2. same district, any other shift
//   3. their preferred districts, same shift first
//   4. any other district (lowest number first), same shift first
// Accessibility: ground floor when needed; a scribe gets a 2nd ground-floor
// seat in the same centre and shift. Others use normal seats first.
export type FreeSeat = Seat;
export type Move = { applicationId: string; role: 'candidate' | 'scribe'; seatId: number | null };

export function planMoves(
  movers: (Candidate & { district: number; shift: number })[],
  free: FreeSeat[],
): Move[] {
  const order = [...movers].sort(byCandidateOrder);
  // pools keyed by district|shift|floor -> Pool list (one Pool per centre)
  const pools = new Map<string, Pool[]>();
  const sorted = [...free].sort(bySeatOrder);
  let cur: Seat[] = [];
  const flush = () => {
    if (!cur.length) return;
    const s0 = cur[0]!;
    const k = `${s0.district}|${s0.shift}|${s0.groundFloor ? 'g' : 'n'}`;
    if (!pools.has(k)) pools.set(k, []);
    pools.get(k)!.push(new Pool(cur));
    cur = [];
  };
  for (const s of sorted) {
    const p = cur[0];
    if (p && (p.centreId !== s.centreId || p.shift !== s.shift || p.groundFloor !== s.groundFloor)) flush();
    cur.push(s);
  }
  flush();
  const districts = [...new Set(free.map((s) => s.district))].sort((a, b) => a - b);
  const take = (district: number, shift: number, ground: boolean, k: number) => {
    for (const p of pools.get(`${district}|${shift}|${ground ? 'g' : 'n'}`) ?? []) if (p.remaining >= k) return p.take(k);
    return null;
  };
  const out: Move[] = [];
  for (const c of order) {
    const shifts = [c.shift, ...[1, 2, 3].filter((s) => s !== c.shift)];
    const tries: [number, number][] = [
      [c.district, c.shift],
      ...shifts.slice(1).map((s) => [c.district, s] as [number, number]),
      ...c.prefs.filter((d) => d !== c.district).flatMap((d) => shifts.map((s) => [d, s] as [number, number])),
      ...districts.filter((d) => d !== c.district && !c.prefs.includes(d)).flatMap((d) => shifts.map((s) => [d, s] as [number, number])),
    ];
    const needsGround = c.needsGroundFloor || c.needsScribe;
    const k = c.needsScribe ? 2 : 1;
    let got: Seat[] | null = null;
    for (const [d, s] of tries) {
      got = needsGround ? take(d, s, true, k) : take(d, s, false, 1) ?? take(d, s, true, 1);
      if (got) break;
    }
    out.push({ applicationId: c.applicationId, role: 'candidate', seatId: got?.[0]?.id ?? null });
    if (c.needsScribe) out.push({ applicationId: c.applicationId, role: 'scribe', seatId: got?.[1]?.id ?? null });
  }
  return out;
}
