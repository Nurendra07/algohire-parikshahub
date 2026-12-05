// Property test (invariants 2 and 3) over RANDOM SEQUENCES OF ACTIONS, not
// hand-picked cases. Each run builds a random exam board step by step: add
// applicants (random preferences, accessibility needs, scribes), open centres,
// cancel centres, and allocate. After every allocation the invariants are
// checked, and the same input in a different order must give the identical
// result.
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { allocate, type Candidate, type Seat } from './algorithm.ts';

const DISTRICTS = 4;

type Centre = { id: number; district: number; seatsPerShift: number; groundFloor: number; cancelled: boolean };
type Action =
  | { kind: 'apply'; n: number; accessibleRate: number; scribeRate: number; seed: number }
  | { kind: 'open'; district: number; seatsPerShift: number; groundShare: number }
  | { kind: 'cancel'; pick: number }
  | { kind: 'allocate'; shuffleSeed: number };

const action: fc.Arbitrary<Action> = fc.oneof(
  fc.record({ kind: fc.constant('apply' as const), n: fc.integer({ min: 1, max: 40 }), accessibleRate: fc.double({ min: 0, max: 0.5, noNaN: true }), scribeRate: fc.double({ min: 0, max: 0.3, noNaN: true }), seed: fc.integer() }),
  fc.record({ kind: fc.constant('open' as const), district: fc.integer({ min: 1, max: DISTRICTS }), seatsPerShift: fc.integer({ min: 1, max: 15 }), groundShare: fc.double({ min: 0, max: 1, noNaN: true }) }),
  fc.record({ kind: fc.constant('cancel' as const), pick: fc.nat() }),
  fc.record({ kind: fc.constant('allocate' as const), shuffleSeed: fc.integer() }),
);

function lcg(seed: number) {
  let s = seed >>> 0 || 1;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

function seatsOf(centres: Centre[]): Seat[] {
  const out: Seat[] = [];
  for (const c of centres) {
    if (c.cancelled) continue;
    for (let shift = 1; shift <= 3; shift++) {
      for (let n = 1; n <= c.seatsPerShift; n++) out.push({ id: c.id * 10_000 + shift * 1_000 + n, centreId: c.id, district: c.district, shift, seatNo: n, groundFloor: n <= c.groundFloor });
    }
  }
  return out;
}

function shuffle<T>(xs: T[], seed: number): T[] {
  const r = lcg(seed);
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

function check(cands: Candidate[], seats: Seat[], res: ReturnType<typeof allocate>) {
  const byId = new Map(seats.map((s) => [s.id, s]));
  const used = new Set<number>();
  const load = new Map<string, number>();
  const cap = new Map<string, number>();
  for (const s of seats) cap.set(`${s.centreId}/${s.shift}`, (cap.get(`${s.centreId}/${s.shift}`) ?? 0) + 1);
  const mine = new Map<string, Seat>();
  const scribe = new Map<string, Seat>();
  for (const a of res.assignments) {
    if (used.has(a.seatId)) throw new Error(`seat ${a.seatId} used twice`);
    used.add(a.seatId);
    const s = byId.get(a.seatId);
    if (!s) throw new Error(`assigned a seat that does not exist: ${a.seatId}`);
    const k = `${s.centreId}/${s.shift}`;
    load.set(k, (load.get(k) ?? 0) + 1);
    const m = a.role === 'candidate' ? mine : scribe;
    if (m.has(a.applicationId)) throw new Error(`${a.applicationId} holds two ${a.role} seats`);
    m.set(a.applicationId, s);
  }
  for (const [k, n] of load) if (n > cap.get(k)!) throw new Error(`invariant 2: ${k} has ${n} > ${cap.get(k)}`);
  const unalloc = new Set(res.unallocated.map((u) => u.applicationId));
  for (const c of cands) {
    if (mine.has(c.applicationId) === unalloc.has(c.applicationId)) throw new Error(`invariant 3: ${c.applicationId} is not exactly one of seated/unallocated`);
    const s = mine.get(c.applicationId);
    if (s && (c.needsGroundFloor || c.needsScribe) && !s.groundFloor) throw new Error(`accessibility: ${c.applicationId} not on the ground floor`);
    if (s && c.needsScribe) {
      const sc = scribe.get(c.applicationId);
      if (!sc || sc.centreId !== s.centreId || sc.shift !== s.shift || !sc.groundFloor) throw new Error(`scribe of ${c.applicationId} not seated with them`);
    }
    if (!s && !c.needsScribe && !c.needsGroundFloor && used.size < seats.length) {
      // Someone without special needs is only refused when every seat is taken.
      throw new Error(`${c.applicationId} refused while ${seats.length - used.size} seats are free`);
    }
  }
}

describe('property: invariants 2 and 3 under random action sequences', () => {
  it('holds after every allocation, and re-running is identical', () => {
    fc.assert(
      fc.property(fc.array(action, { minLength: 1, maxLength: 25 }), (actions) => {
        const centres: Centre[] = [];
        const cands: Candidate[] = [];
        let t = 0;
        for (const a of actions) {
          if (a.kind === 'apply') {
            const r = lcg(a.seed);
            for (let i = 0; i < a.n; i++) {
              const scribe = r() < a.scribeRate;
              const prefs = shuffle([1, 2, 3, 4], Math.floor(r() * 1e9)).slice(0, 3) as [number, number, number];
              t += Math.floor(r() * 3); // equal times happen; the application number breaks ties
              cands.push({ applicationId: `c${cands.length}`, applicationNo: cands.length + 1, appliedAtMs: t, prefs, needsGroundFloor: scribe || r() < a.accessibleRate, needsScribe: scribe });
            }
          } else if (a.kind === 'open') {
            centres.push({ id: centres.length + 1, district: a.district, seatsPerShift: a.seatsPerShift, groundFloor: Math.round(a.seatsPerShift * a.groundShare), cancelled: false });
          } else if (a.kind === 'cancel') {
            const open = centres.filter((c) => !c.cancelled);
            if (open.length) open[a.pick % open.length]!.cancelled = true;
          } else {
            const seats = seatsOf(centres);
            const res = allocate(cands, seats);
            check(cands, seats, res);
            const again = allocate(shuffle(cands, a.shuffleSeed), shuffle(seats, a.shuffleSeed + 1));
            if (again.resultHash !== res.resultHash) throw new Error('invariant 3: re-run on the same data gave a different result');
          }
        }
      }),
      { numRuns: 150 },
    );
  });
});
