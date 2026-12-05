// Deterministic centre generator: 30 districts x 15 centres = 450 centres of
// 200-1,200 seats per shift (the brief's numbers). About 25% of each centre's
// seats are on the ground floor. Total capacity is raised until it covers
// the expected candidates with ~6% spare.
import { prng } from '@ph/shared';

export const DISTRICTS = 30;
export const CENTRES_PER_DISTRICT = 15;
export const SHIFTS = 3;

export type CentreSpec = { id: number; district: number; name: string; seatsPerShift: number; groundFloorSeats: number };

export function generateCentres(seed: number, expectedCandidates: number): CentreSpec[] {
  const r = prng(seed);
  const centres: CentreSpec[] = [];
  let id = 1;
  for (let d = 1; d <= DISTRICTS; d++) {
    for (let c = 1; c <= CENTRES_PER_DISTRICT; c++) {
      const seatsPerShift = r.int(4, 24) * 50; // 200..1200
      centres.push({ id, district: d, name: `D${String(d).padStart(2, '0')} Centre ${c}`, seatsPerShift, groundFloorSeats: 0 });
      id++;
    }
  }
  const needed = Math.ceil(expectedCandidates * 1.06);
  const total = () => centres.reduce((n, c) => n + c.seatsPerShift * SHIFTS, 0);
  // Grow centres round-robin (capped at 1,200) until there is enough room.
  for (let i = 0; total() < needed && i < 100_000; i++) {
    const c = centres[i % centres.length]!;
    if (c.seatsPerShift < 1200) c.seatsPerShift += 50;
  }
  for (const c of centres) c.groundFloorSeats = Math.round(c.seatsPerShift * 0.25);
  return centres;
}
