// Property test (invariant 4) against the RUNNING system: random sequences of
// hub actions over a small pool of batches (full upload, broken + resumed,
// re-upload, two hubs at once, different chunk sizes). Whatever the sequence,
// every sheet of every batch touched must exist exactly once, nothing may be
// lost, and nothing may be announced twice.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { api, SEED, waitFor } from './helpers.ts';

const SCAN = process.env.SCANNING_URL;
const HUB = process.env.SIM_HUB_URL;
const SHEETS_PER_BATCH = 30;

type Act =
  | { kind: 'upload'; batch: number; chunk: number }
  | { kind: 'broken'; batch: number; chunk: number; breakAt: number }
  | { kind: 'twoHubs'; batch: number; chunk: number };

const act: fc.Arbitrary<Act> = fc.oneof(
  fc.record({ kind: fc.constant('upload' as const), batch: fc.integer({ min: 0, max: 2 }), chunk: fc.constantFrom(256, 1_024, 4_096) }),
  fc.record({ kind: fc.constant('broken' as const), batch: fc.integer({ min: 0, max: 2 }), chunk: fc.constantFrom(256, 1_024), breakAt: fc.integer({ min: 1, max: 5_000 }) }),
  fc.record({ kind: fc.constant('twoHubs' as const), batch: fc.integer({ min: 0, max: 2 }), chunk: fc.constantFrom(512, 2_048) }),
);

describe.skipIf(!SCAN || !HUB)('property: invariant 4 under random upload sequences', () => {
  let run = 0;

  it('every sheet ends up recorded exactly once', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(act, { minLength: 1, maxLength: 6 }), async (acts) => {
        run++;
        // Roll numbers above any real candidate (900k), unique per run of this property.
        const base = 2_000_000 + (SEED % 50_000) * 1_000 + run * 100;
        const batch = (b: number) => ({ hubId: `hub-p${b}`, seed: base + b, sheets: SHEETS_PER_BATCH, startApplicationNo: base + b * SHEETS_PER_BATCH, shift: 1 });
        const uploadIds: string[] = [];
        const touched = new Set<number>();

        for (const a of acts) {
          touched.add(a.batch);
          const b = { ...batch(a.batch), chunkBytes: a.chunk };
          if (a.kind === 'upload') {
            const r = (await api(HUB, '/admin/upload', b)).body;
            if (r.uploadId) uploadIds.push(r.uploadId);
          } else if (a.kind === 'broken') {
            const r = (await api(HUB, '/admin/upload', { ...b, breakAfterBytes: a.breakAt })).body;
            if (r.status === 'interrupted') {
              const resumed = (await api(HUB, '/admin/upload', { ...b, resumeUploadId: r.uploadId })).body;
              expect(resumed.status).toBe('completed');
            }
            if (r.uploadId) uploadIds.push(r.uploadId);
          } else {
            const [x, y] = await Promise.all([api(HUB, '/admin/upload', b), api(HUB, '/admin/upload', { ...b, hubId: `${b.hubId}-twin` })]);
            for (const r of [x.body, y.body]) if (r.uploadId) uploadIds.push(r.uploadId);
          }
        }

        // Wait for every upload this sequence started to be ingested.
        for (const id of uploadIds) {
          await waitFor(`upload ${id} ingested`, async () => (await api(SCAN, `/uploads/${id}`)).body.status === 'ingested', 120_000);
        }

        // Each touched batch: every sheet exists, exactly once (the barcode is the key).
        for (const b of touched) {
          const { startApplicationNo } = batch(b);
          for (let i = 0; i < SHEETS_PER_BATCH; i++) {
            const r = await api(SCAN, `/sheets/SH-1-${startApplicationNo + i}`);
            expect(r.status, `sheet SH-1-${startApplicationNo + i} lost`).toBe(200);
          }
        }
        // Across all uploads of this sequence: new sheets == distinct sheets.
        const results = await Promise.all(uploadIds.map(async (id) => (await api(SCAN, `/uploads/${id}`)).body.ingestResult));
        const fresh = results.reduce((n, r) => n + r.new, 0);
        expect(fresh).toBe(touched.size * SHEETS_PER_BATCH);
        const inv = (await api(SCAN, '/admin/invariants')).body;
        expect(inv.invariant4).toEqual({ lostSheets: [], announcedNotOnce: [], notAnnounced: [] });
      }),
      { numRuns: 6, seed: SEED, endOnFailure: true },
    );
  }, 900_000);
});
