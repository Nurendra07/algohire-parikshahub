// Scenario 7: "A hub's upload breaks halfway, then resumes. Another hub
// uploads the same batch twice." Invariant 4: no answer sheet is lost, or
// recorded twice, however many times it is uploaded.
import { describe, expect, it } from 'vitest';
import { api, SEED, waitFor } from './helpers.ts';

const SCAN = process.env.SCANNING_URL;
const HUB = process.env.SIM_HUB_URL;

describe.skipIf(!SCAN || !HUB)('scenario 7: resumable, de-duplicated sheet uploads', () => {
  // Roll numbers and sheet contents both come from the scenario seed.
  const base = 100_000 + (SEED % 700_000);
  const seed = SEED;

  const ingested = (uploadId: string) =>
    waitFor(`upload ${uploadId} ingested`, async () => {
      const u = (await api(SCAN, `/uploads/${uploadId}`)).body;
      if (u.status === 'failed') throw new Error(u.error);
      return u.status === 'ingested' ? u : null;
    }, 120_000);

  it('a broken upload resumes from the server offset; a torn chunk is rejected; nothing is lost', async () => {
    const batch = { hubId: 'hub-07', seed, sheets: 300, startApplicationNo: base, shift: 1, chunkBytes: 4_096 };
    const first = (await api(HUB, '/admin/upload', { ...batch, breakAfterBytes: 20_000 })).body;
    expect(first.status).toBe('interrupted');
    expect(first.tornChunkRejected).toBe(true);
    const mid = (await api(SCAN, `/uploads/${first.uploadId}`)).body;
    expect(mid.status).toBe('receiving');
    expect(mid.receivedBytes).toBe(first.sentBytes);
    expect(mid.receivedBytes).toBeLessThan(mid.totalBytes);

    const resumed = (await api(HUB, '/admin/upload', { ...batch, resumeUploadId: first.uploadId })).body;
    expect(resumed.status).toBe('completed');
    expect(resumed.resumedFrom).toBe(first.sentBytes);

    const done = await ingested(first.uploadId);
    expect(done.ingestResult).toMatchObject({ sheets: 300, new: 300, duplicates: 0, conflicts: 0 });

    // Another hub uploads the very same batch again: recognised before any byte is sent.
    const again = (await api(HUB, '/admin/upload', { ...batch, hubId: 'hub-12' })).body;
    expect(again.status).toBe('duplicate_batch');
    expect(again.duplicateOf).toBe(first.uploadId);
  });

  it('the same batch uploaded twice at the same time: every sheet recorded exactly once', async () => {
    const batch = { hubId: 'hub-21', seed: seed + 1, sheets: 250, startApplicationNo: base + 1_000, shift: 2, chunkBytes: 8_192 };
    const [a, b] = await Promise.all([api(HUB, '/admin/upload', batch), api(HUB, '/admin/upload', { ...batch, hubId: 'hub-22' })]);
    const ids = [a.body, b.body].filter((x) => x.status === 'completed').map((x) => x.uploadId);
    expect(ids.length).toBeGreaterThanOrEqual(1);
    const results = await Promise.all(ids.map(ingested));
    const totalNew = results.reduce((n, r) => n + r.ingestResult.new, 0);
    const totalDup = results.reduce((n, r) => n + r.ingestResult.duplicates, 0);
    expect(totalNew).toBe(250); // each sheet once
    expect(totalNew + totalDup).toBe(250 * ids.length);

    const sheet = (await api(SCAN, `/sheets/SH-2-${base + 1_000}`)).body;
    expect(sheet.status).toBe('read');
  });

  it('unreadable and corrupt sheets are recorded and flagged, not dropped', async () => {
    const batch = { hubId: 'hub-30', seed: seed + 2, sheets: 120, startApplicationNo: base + 2_000, shift: 3, unreadableRate: 0.2, corruptCount: 3 };
    const up = (await api(HUB, '/admin/upload', batch)).body;
    const done = await ingested(up.uploadId);
    expect(done.ingestResult.new).toBe(120);
    expect(done.ingestResult.corrupt).toBe(3);
    expect(done.ingestResult.needsReview).toBeGreaterThan(0);
  });

  it('invariant 4 holds across everything uploaded so far', async () => {
    const inv = (await api(SCAN, '/admin/invariants')).body;
    expect(inv.invariant4).toEqual({ lostSheets: [], announcedNotOnce: [], notAnnounced: [] });
    expect(inv.ok).toBe(true);
  });
});
