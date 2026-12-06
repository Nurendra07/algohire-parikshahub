// Scenario 8: "Some sheets cannot be read by the machine. They go to a human
// review queue, and normalisation and results must wait until every one is
// resolved." The rule is enforced twice: the normalise job refuses (NotReady,
// retried) while any sheet awaits review, and the results readiness gate
// reports the queue, so publishing is refused.
import { describe, expect, it } from 'vitest';
import { api, SEED, sleep, waitFor } from './helpers.ts';

const SCORE = process.env.SCORING_URL;
const SCAN = process.env.SCANNING_URL;
const HUB = process.env.SIM_HUB_URL;
const RESULTS = process.env.RESULTS_URL;

const REVIEW_REASON = /sheet\(s\) awaiting human review/;

describe.skipIf(!SCORE || !SCAN || !HUB || !RESULTS)('scenario 8: unreadable sheets block normalisation until reviewed', () => {
  // Shift-2 roll numbers in a range no other test or demo upload uses:
  // scenario 7 < 802,200; scenario 10 870,000-894,999; property-04 2,000,000+;
  // 16 3,000,000+; 15 4,000,000+; 17 5,000,000-13,999,999. This one: 20,000,000+.
  const SHEETS = 300;
  const base = 20_000_000 + (SEED % 90_000) * 1_000;

  const latestVersion = async () => {
    const r = await api(SCORE, '/normalisations/latest');
    return r.status === 200 ? (r.body.version as number) : 0;
  };

  /** Resolve every sheet in the review queue (it lists up to 500 at a time). */
  async function resolveAll() {
    let resolved = 0;
    for (;;) {
      const pending = (await api(SCORE, '/review')).body as { sheetId: string; marks: string }[];
      if (pending.length === 0) return resolved;
      for (const p of pending) {
        const r = await api(SCORE, `/review/${p.sheetId}`, { marks: p.marks.replace(/\?/g, 'A'), reviewer: 'test-examiner' });
        if (r.status === 200) resolved++;
      }
    }
  }

  it('a sheet awaiting review blocks normalisation and publication; resolving the queue unblocks both', async () => {
    // 0. A clean starting point: an answer key for every shift, nothing in review.
    for (const shift of [1, 2, 3]) {
      if ((await api(SCORE, `/keys/${shift}`)).body.length === 0) {
        const answers = Array.from({ length: 150 }, (_, i) => 'ABCD'[(i * 7 + shift) % 4]!);
        const r = (await api(SCORE, '/keys', { shift, answers, reason: 'provisional key' })).body;
        await waitFor(`key run for shift ${shift} scored`, async () => (await api(SCORE, `/rescore-runs/${r.runId}`)).body.step !== 'scoring', 300_000);
      }
    }
    await resolveAll();

    // 1. A hub uploads a batch where about 1 sheet in 5 has an unreadable mark.
    const up = (await api(HUB, '/admin/upload', { hubId: 'hub-08', seed: base, sheets: SHEETS, startApplicationNo: base, shift: 2, unreadableRate: 0.2 })).body;
    const done = await waitFor('batch ingested', async () => {
      const u = (await api(SCAN, `/uploads/${up.uploadId}`)).body;
      if (u.status === 'failed') throw new Error(u.error);
      return u.status === 'ingested' ? u : null;
    }, 120_000);
    expect(done.ingestResult.new).toBe(SHEETS);
    const flagged = done.ingestResult.needsReview as number;
    expect(flagged).toBeGreaterThan(0);
    await waitFor('every sheet reached scoring', async () => (await api(SCORE, `/sheets/SH-2-${base + SHEETS - 1}`)).status === 200, 120_000);
    const queued = await waitFor('our unreadable sheets are in the review queue', async () => {
      const q = ((await api(SCORE, '/review?shift=2')).body as { applicationNo: number; unreadable: boolean }[]).filter((s) => s.applicationNo >= base && s.applicationNo < base + SHEETS);
      return q.length === flagged ? q : null;
    }, 60_000);
    console.log(`${SHEETS} sheets uploaded; ${queued.length} unreadable -> human review queue`);

    // 2. Normalisation is asked for, and refuses: no new version appears.
    const before = await latestVersion();
    expect((await api(SCORE, '/admin/normalise', { reason: 'scenario 8: attempt while sheets await review' })).status).toBe(202);
    await sleep(8_000); // the job has run (and been retried) at least once by now
    expect(await latestVersion()).toBe(before);

    // 3. The readiness gate names the queue, and publishing results is refused.
    if (before > 0) {
      const gate = (await api(SCORE, `/normalisations/${before}/readiness`)).body;
      expect(gate.ready).toBe(false);
      expect(gate.reasons.some((r: string) => REVIEW_REASON.test(r))).toBe(true);
    }
    const pub = await api(RESULTS, '/admin/publications', { publishAt: new Date(Date.now() + 3_600_000).toISOString(), reason: 'scenario 8: must be refused' });
    expect(pub.status).toBe(409);
    if (before > 0) expect(pub.body.reasons.some((r: string) => REVIEW_REASON.test(r))).toBe(true);

    // 4. Examiners resolve every queued sheet (each is scored on resolution).
    const resolved = await resolveAll();
    expect(resolved).toBeGreaterThanOrEqual(queued.length);
    const one = (await api(SCORE, `/sheets/SH-2-${queued[0]!.applicationNo}`)).body;
    expect(one.status).toBe('resolved');
    expect(one.reviewedBy).toBe('test-examiner');
    expect(one.marks).not.toMatch(/\?/);

    // 5. Every shift's key final (as on result day), then normalise again: a new version, ready to publish.
    for (const shift of [1, 2, 3]) {
      const keys = (await api(SCORE, `/keys/${shift}`)).body as any[];
      if (keys.length && keys[keys.length - 1].status !== 'final') {
        const r = (await api(SCORE, `/keys/${shift}/revisions`, { status: 'final', reason: `final answer key, shift ${shift}` })).body;
        await waitFor(`final key run shift ${shift}`, async () => (await api(SCORE, `/rescore-runs/${r.runId}`)).body.step === 'completed', 300_000);
      }
    }
    expect((await api(SCORE, '/admin/normalise', { reason: 'scenario 8: review queue resolved' })).status).toBe(202);
    const gate = await waitFor('a new normalisation that passes the readiness gate', async () => {
      const v = await latestVersion();
      if (v <= before) return null;
      const g = (await api(SCORE, `/normalisations/${v}/readiness`)).body;
      return g.ready ? g : null;
    }, 300_000);
    expect(gate.reasons).toEqual([]);

    // Our formerly unreadable sheet has a mark in that normalisation.
    const marks = (await api(SCORE, `/candidates/${queued[0]!.applicationNo}/marks`)).body;
    expect(marks.trace.sheetId).toBe(`SH-2-${queued[0]!.applicationNo}`);
    expect(marks.trace.normVersion).toBeGreaterThanOrEqual(gate.version);

    const inv = (await api(SCORE, '/admin/invariants')).body;
    expect(inv.coverage.awaitingReview).toBe(0);
    expect(inv.invariant5.untraceableMarks).toEqual([]);
    expect(inv.neverScoredTwice.duplicates).toEqual([]);
  }, 900_000);
});
