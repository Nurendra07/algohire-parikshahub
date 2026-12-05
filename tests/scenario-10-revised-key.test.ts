// Scenario 10: "The revised key changes 3 answers and drops 1 question. Every
// affected sheet is re-scored, normalisation is recomputed, and each candidate
// can see why their marks changed."
import { describe, expect, it } from 'vitest';
import { prng } from '@ph/shared';
import { api, SEED, waitFor } from './helpers.ts';

const SCORE = process.env.SCORING_URL;
const SCAN = process.env.SCANNING_URL;
const HUB = process.env.SIM_HUB_URL;

const answersFor = (shift: number) => {
  const r = prng(1000 + shift);
  return Array.from({ length: 150 }, () => 'ABCD'[r.int(0, 3)]!);
};

describe.skipIf(!SCORE || !SCAN || !HUB)('scenario 10: revised key -> re-score -> re-normalise -> explained', () => {
  // Shift-3 roll numbers in a range no other test or demo upload uses:
  // scenario 7 stays below 802,200; the throughput runs used 850,000-869,999.
  const base = 870_000 + (SEED % 25_000);

  async function runDone(runId: string) {
    return waitFor(`re-score run ${runId} completed`, async () => {
      const r = (await api(SCORE, `/rescore-runs/${runId}`)).body;
      return r.step === 'completed' ? r : null;
    }, 300_000);
  }

  async function clearReviewQueue() {
    const pending = (await api(SCORE, '/review')).body as { sheetId: string; marks: string }[];
    for (const p of pending) await api(SCORE, `/review/${p.sheetId}`, { marks: p.marks.replace(/\?/g, 'A'), reviewer: 'test-examiner' });
  }

  it('re-scores every sheet of the shift, recomputes normalisation, and explains each change', async () => {
    // 1. Fresh sheets for shift 3.
    const up = (await api(HUB, '/admin/upload', { hubId: 'hub-10', seed: base, sheets: 400, startApplicationNo: base, shift: 3 })).body;
    await waitFor('batch ingested', async () => (await api(SCAN, `/uploads/${up.uploadId}`)).body.status === 'ingested', 120_000);
    await waitFor('sheets reached scoring', async () => (await api(SCORE, `/sheets/SH-3-${base + 399}`)).status === 200, 120_000);

    // 2. A provisional key for every shift that lacks one; people resolve unreadable sheets.
    for (const shift of [1, 2, 3]) {
      if ((await api(SCORE, `/keys/${shift}`)).body.length === 0) {
        const r = (await api(SCORE, '/keys', { shift, answers: answersFor(shift), reason: 'provisional key' })).body;
        await waitFor(`key run for shift ${shift} scored`, async () => (await api(SCORE, `/rescore-runs/${r.runId}`)).body.step !== 'scoring', 300_000);
      }
    }
    await clearReviewQueue();

    // 3. A normalisation that includes our candidate BEFORE the revision.
    await api(SCORE, '/admin/normalise', { reason: 'baseline before revision' });
    const candidate = base + 7;
    await waitFor('baseline marks for candidate', async () => (await api(SCORE, `/candidates/${candidate}/marks`)).status === 200, 120_000);
    const before = (await api(SCORE, `/candidates/${candidate}/marks`)).body;
    const keysBefore = (await api(SCORE, '/keys/3')).body as any[];
    const prevVersion = keysBefore[keysBefore.length - 1].version;

    // 4. The revision: 3 answers change, 1 question dropped. Chosen relative to
    //    the CURRENT key (earlier runs may already have revised it), so each
    //    one is a real change.
    const prevKey = keysBefore[keysBefore.length - 1].key as { accept: string[]; dropped: boolean }[];
    const live = Array.from({ length: 150 }, (_, i) => i + 1).filter((q) => !prevKey[q - 1]!.dropped);
    const [c1, c2, c3] = live;
    const dropQ = live[live.length - 1]!;
    const flip = (q: number) => (prevKey[q - 1]!.accept.join() === 'A' ? ['B'] : ['A']);
    const rev = (await api(SCORE, '/keys/3/revisions', {
      changes: [{ q: c1!, accept: flip(c1!) }, { q: c2!, accept: flip(c2!) }, { q: c3!, accept: flip(c3!) }],
      drop: [dropQ],
      reason: `Revised key after objections: Q${c1}, Q${c2}, Q${c3} changed; Q${dropQ} dropped`,
    })).body;
    expect(rev.version).toBe(prevVersion + 1);
    expect(rev.sheets).toBeGreaterThanOrEqual(400);

    const run = await runDone(rev.runId);
    expect(run.chunkCounts.done).toBe(run.chunks);

    // 5. Every eligible sheet is in the new normalisation; every mark is traceable.
    const inv = (await api(SCORE, '/admin/invariants')).body;
    expect(inv.latestNormVersion).toBe(run.normVersion);
    expect(inv.invariant5.untraceableMarks).toEqual([]);
    expect(inv.neverScoredTwice.duplicates).toEqual([]);
    expect(inv.coverage.sheetsMissingFromLatestNormalisation).toEqual([]);

    // 6. The candidate sees what changed and why.
    const after = (await api(SCORE, `/candidates/${candidate}/marks`)).body;
    expect(after.current.keyVersion).toBe(rev.version);
    expect(after.trace).toMatchObject({ sheetId: `SH-3-${candidate}`, keyVersion: rev.version, normVersion: run.normVersion });
    expect(after.trace.imageKey).toMatch(/^sheets\/SH-3-/);
    const change = after.changes[after.changes.length - 1];
    expect(change.to.keyVersion).toBe(rev.version);
    const qs = change.answerKey.questions.map((q: any) => q.q);
    expect(qs).toContain(dropQ); // dropped: always listed, everyone gets the mark
    for (const q of qs) expect([c1, c2, c3, dropQ]).toContain(q);
    expect(change.answerKey.rawChange).toBeCloseTo(change.to.raw - change.from.raw);
    expect(after.history.length).toBeGreaterThan(before.history.length);
  }, 900_000);
});
