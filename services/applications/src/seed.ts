// Demo/load data: N applicants generated from a seed. The same seed always
// gives the same applicants (same ids, times and preferences), so allocation
// re-runs and scenario runs are repeatable.
//
// Seeded applicants are treated as already paid (as if imported from an
// offline payment batch). They emit only applications.confirmed, so payments
// does not open 9 lakh charges that nobody will pay. Real applicants go through
// POST /applications and the full payment flow.
import { addManyToOutbox, Events, prng, type Db, type Logger } from '@ph/shared';
import { applications, inbox, outbox, SCHEMA } from './schema.ts';

const FIRST = ['Aarav', 'Diya', 'Ishaan', 'Kavya', 'Rohan', 'Sneha', 'Vikram', 'Ananya', 'Arjun', 'Meera', 'Kiran', 'Lakshmi'];
const LAST = ['Reddy', 'Rao', 'Naidu', 'Sharma', 'Iyer', 'Patel', 'Khan', 'Das', 'Varma', 'Gupta'];
const CATEGORIES = ['GEN', 'OBC', 'SC', 'ST', 'EWS'];
const DISTRICTS = 30;
const WINDOW_START = Date.parse('2026-09-01T04:30:00Z'); // applications open
const WINDOW_MS = 30 * 24 * 3600_000; // for 30 days

export type SeedStatus = { state: 'idle' | 'running' | 'done' | 'failed'; target: number; inserted: number; startedAt?: string; finishedAt?: string; error?: string };
export const seedStatus: SeedStatus = { state: 'idle', target: 0, inserted: 0 };

export async function seedApplicants(db: Db, log: Logger, count: number, seed: number, batch = 2_000) {
  const r = prng(seed);
  const tables = { outbox, inbox };
  Object.assign(seedStatus, { state: 'running', target: count, inserted: 0, startedAt: new Date().toISOString(), finishedAt: undefined, error: undefined });
  // Application times increase monotonically with small random gaps, like real traffic.
  const meanGap = WINDOW_MS / count;
  let t = WINDOW_START;
  try {
    for (let done = 0; done < count; done += batch) {
      const rows: (typeof applications.$inferInsert)[] = [];
      for (let i = done; i < Math.min(count, done + batch); i++) {
        t += Math.max(1, Math.floor(r.next() * 2 * meanGap));
        const prefs = new Set<number>();
        while (prefs.size < 3) prefs.add(r.int(1, DISTRICTS));
        const [d1, d2, d3] = [...prefs];
        const scribe = r.chance(0.005);
        rows.push({
          id: r.uuid(),
          name: `${r.pick(FIRST)} ${r.pick(LAST)}`,
          dob: `${r.int(1990, 2005)}-${String(r.int(1, 12)).padStart(2, '0')}-${String(r.int(1, 28)).padStart(2, '0')}`,
          email: `applicant${seed}_${i}@example.test`,
          phone: String(6_000_000_000 + i),
          category: r.pick(CATEGORIES),
          waiverEligible: false,
          district1: d1!,
          district2: d2!,
          district3: d3!,
          needsGroundFloor: scribe || r.chance(0.02),
          needsScribe: scribe,
          appliedAt: new Date(t),
          feeStatus: 'paid' as const,
          confirmedAt: new Date(t),
        });
      }
      await db.transaction(async (tx) => {
        const inserted = await tx.insert(applications).values(rows).onConflictDoNothing().returning();
        await addManyToOutbox(
          tx,
          tables,
          inserted.map((a) =>
            Events.ApplicationConfirmed.make({
              producer: SCHEMA,
              aggregateId: a.id,
              payload: {
                applicationId: a.id,
                applicationNo: a.applicationNo,
                appliedAt: a.appliedAt.toISOString(),
                dob: a.dob,
                districtPrefs: [a.district1, a.district2, a.district3],
                needsGroundFloor: a.needsGroundFloor || a.needsScribe,
                needsScribe: a.needsScribe,
                feeStatus: 'paid',
              },
            }),
          ),
        );
      });
      seedStatus.inserted = Math.min(count, done + batch);
      if ((done / batch) % 50 === 0) log.info({ inserted: seedStatus.inserted, count }, 'seeding applicants');
    }
    Object.assign(seedStatus, { state: 'done', finishedAt: new Date().toISOString() });
  } catch (err) {
    Object.assign(seedStatus, { state: 'failed', error: String(err) });
    log.error({ err }, 'seed failed');
  }
}
