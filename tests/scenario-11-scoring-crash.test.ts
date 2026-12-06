// Scenario 11: "A scoring worker crashes halfway through re-scoring."
// The crash is a real process exit (code 137) in the middle of a chunk,
// armed by a one-shot fault switch. Docker restarts the worker; BullMQ hands
// the unfinished chunk out again; scores already written are skipped by the
// primary key (sheet, key version); the saga then normalises once.
import { Redis } from 'ioredis';
import { afterAll, describe, expect, it } from 'vitest';
import { api, waitFor } from './helpers.ts';

const SCORE = process.env.SCORING_URL;
const SCAN = process.env.SCANNING_URL;
const HUB = process.env.SIM_HUB_URL;
// Its own 4,000 shift-2 sheets (real roll numbers, a range no other test uses),
// so the crash after 3,000 always lands mid-run, whatever data the stack had.
const BASE = 820_000;
const SHEETS = 4_000;

describe.skipIf(!SCORE || !SCAN || !HUB)('scenario 11: a scoring worker crashes mid re-score', () => {
  const redis = new Redis(process.env.REDIS_URL!);
  afterAll(() => redis.disconnect());

  it('the re-score completes with every sheet scored exactly once and one normalisation', async () => {
    // Make sure shift 2 holds enough sheets (a repeat run gets duplicate_batch: they are already there).
    const up = (await api(HUB, '/admin/upload', { hubId: 'hub-11', seed: BASE, sheets: SHEETS, startApplicationNo: BASE, shift: 2 })).body;
    if (up.uploadId) await waitFor('shift-2 batch ingested', async () => (await api(SCAN, `/uploads/${up.uploadId}`)).body.status === 'ingested', 300_000);
    await waitFor('sheets reached scoring', async () => (await api(SCORE, `/sheets/SH-2-${BASE + SHEETS - 1}`)).status === 200, 300_000);

    const keys = (await api(SCORE, '/keys/2')).body as any[];
    expect(keys.length).toBeGreaterThan(0); // demo-seed publishes provisional keys
    const prev = keys[keys.length - 1];
    const live = prev.key.map((k: any, i: number) => ({ q: i + 1, ...k })).filter((k: any) => !k.dropped);
    const q = live[0];

    // Normalisation waits for each shift's review queue (scenario 8 rule): clear it first.
    for (const p of (await api(SCORE, '/review')).body as { sheetId: string; marks: string }[]) {
      await api(SCORE, `/review/${p.sheetId}`, { marks: p.marks.replace(/\?/g, 'A'), reviewer: 'test-examiner' });
    }

    // Arm the crash BEFORE the revision: the worker exits after 3,000 sheets
    // (shift 2 now holds at least 4,000), mid-chunk.
    const before = (await api(SCORE, '/admin/invariants')).body;
    await api(SCORE, '/admin/faults', { crashAfter: 3_000 });
    const rev0 = await api(SCORE, '/keys/2/revisions', {
      changes: [{ q: q.q, accept: q.accept.join() === 'A' ? ['B'] : ['A'] }],
      reason: `scenario 11: revision with a worker crash (Q${q.q})`,
    });
    const total = rev0.body.sheets as number;
    expect(total).toBeGreaterThan(3_000);

    const run = await waitFor(
      're-score run completed despite the crash',
      async () => {
        const r = (await api(SCORE, `/rescore-runs/${rev0.body.runId}`)).body;
        return r.step === 'completed' ? r : null;
      },
      600_000,
    );

    // The crash really happened: the one-shot fault was consumed.
    expect(await redis.exists('fault:scoring:crash_after')).toBe(0);

    // Every chunk done; every eligible sheet in the new normalisation; nothing scored twice.
    expect(run.chunkCounts.done).toBe(run.chunks);
    const inv = (await api(SCORE, '/admin/invariants')).body;
    expect(inv.neverScoredTwice.duplicates).toEqual([]);
    expect(inv.invariant5.untraceableMarks).toEqual([]);
    expect(inv.coverage.sheetsMissingFromLatestNormalisation).toEqual([]);
    expect(inv.latestNormVersion).toBeGreaterThan(before.latestNormVersion ?? 0);
    console.log(`re-scored ${total} sheets in ${run.chunks} chunks; completed with a worker crash; norm v${run.normVersion}`);
  }, 900_000);
});
