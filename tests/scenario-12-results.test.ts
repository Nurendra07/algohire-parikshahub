// Scenario 12: "Results go live at the announced minute, for everyone at once.
// Lookups keep working at peak even with the scoring services stopped."
// - Invariant 6: publication is refused until every sheet is scored against
//   the FINAL key (readiness gate).
// - Nobody sees the revision before the minute; at the minute every lookup
//   switches together (the platform clock is moved, not waited for).
// - Lookups are served by results-api from the Redis read model only. It has
//   no route to scoring or any database (see compose.yml), and the read model
//   can be rebuilt from history.
import { afterAll, describe, expect, it } from 'vitest';
import { api, waitFor } from './helpers.ts';

const SCORE = process.env.SCORING_URL;
const RESULTS = process.env.RESULTS_URL;
const LOOKUP = process.env.RESULTS_API_URL;
const APPS = process.env.APPLICATIONS_URL;

describe.skipIf(!SCORE || !RESULTS || !LOOKUP || !APPS)('scenario 12: results at the announced minute', () => {
  afterAll(async () => {
    await api(RESULTS, '/admin/clock', { now: null }); // back to real time
  });

  it('is invisible before the minute, live for everyone at the minute, and survives a read-model wipe', async () => {
    // 1. Make the data publishable: resolve the review queue, finalise every shift's key.
    for (const p of (await api(SCORE, '/review')).body as { sheetId: string; marks: string }[]) {
      await api(SCORE, `/review/${p.sheetId}`, { marks: p.marks.replace(/\?/g, 'A'), reviewer: 'test-examiner' });
    }
    for (const shift of [1, 2, 3]) {
      const keys = (await api(SCORE, `/keys/${shift}`)).body as any[];
      if (keys.length && keys[keys.length - 1].status !== 'final') {
        const r = (await api(SCORE, `/keys/${shift}/revisions`, { status: 'final', reason: `final answer key, shift ${shift}` })).body;
        await waitFor(`final key run shift ${shift}`, async () => (await api(SCORE, `/rescore-runs/${r.runId}`)).body.step === 'completed', 300_000);
      }
    }
    const norm = await waitFor('a normalisation that passes the readiness gate', async () => {
      const latest = (await api(SCORE, '/normalisations/latest')).body;
      const gate = (await api(SCORE, `/normalisations/${latest.version}/readiness`)).body;
      return gate.ready ? latest : null;
    }, 300_000);

    // 2. A real candidate who has a mark in it.
    const marks = (await api(SCORE, `/marks?normVersion=${norm.version}&limit=500`)).body.items as { applicationNo: number }[];
    const nos = marks.map((m) => m.applicationNo).filter((n) => n <= 900_000);
    const dobs = (await api(APPS, '/applications/lookup-by-no', { nos })).body as { applicationNo: number; dob: string }[];
    const cand = dobs[0]!;

    // 3. Schedule revision N for 10 minutes from now (platform time).
    const now = new Date((await api(RESULTS, '/admin/clock')).body.now);
    const publishAt = new Date(now.getTime() + 10 * 60_000);
    const pub = await api(RESULTS, '/admin/publications', { normVersion: norm.version, publishAt: publishAt.toISOString(), reason: 'Final result' });
    expect(pub.status).toBe(202);
    const N = pub.body.revision as number;
    await waitFor(`revision ${N} built`, async () => (await api(RESULTS, `/admin/publications/${N}`)).body.status === 'ready', 300_000);

    // 4. Before the minute: revision N is not visible to anyone.
    const early = await api(LOOKUP, `/results/${cand.applicationNo}?dob=${cand.dob}`);
    expect(early.body.revision).not.toBe(N);

    // 5. At the minute: everyone sees revision N.
    await api(RESULTS, '/admin/clock', { now: new Date(publishAt.getTime() + 1_000).toISOString() });
    const live = await waitFor('revision N live', async () => {
      const r = await api(LOOKUP, `/results/${cand.applicationNo}?dob=${cand.dob}`);
      return r.body.revision === N ? r : null;
    }, 10_000);
    expect(live.body.rank).toBeGreaterThan(0);
    expect(live.body.trace.normVersion).toBe(norm.version);
    expect(live.body).not.toHaveProperty('name'); // no personal details (invariant 10)
    expect((await api(LOOKUP, '/results')).body).toMatchObject({ published: true, revision: N });

    // 6. A wrong date of birth looks exactly like "no result" (no probing roll numbers).
    const wrong = await api(LOOKUP, `/results/${cand.applicationNo}?dob=1900-01-01`);
    expect(wrong.status).toBe(404);
    expect(wrong.body.status).toBe('not_found');

    // 7. The read model is rebuildable from history: wipe and rebuild, lookups still answer.
    await api(RESULTS, '/admin/read-model/rebuild', {});
    expect((await api(LOOKUP, `/results/${cand.applicationNo}?dob=${cand.dob}`)).body.revision).toBe(N);

    const inv = (await api(RESULTS, '/admin/invariants')).body;
    expect(inv.ok).toBe(true);
  }, 900_000);

  it('refuses to publish while a key is still provisional (invariant 6)', async () => {
    const keys = (await api(SCORE, '/keys/1')).body as any[];
    const r = (await api(SCORE, '/keys/1/revisions', { status: 'provisional', reason: 'provisional again (test)' })).body;
    await waitFor('provisional run done', async () => (await api(SCORE, `/rescore-runs/${r.runId}`)).body.step === 'completed', 300_000);
    const refused = await api(RESULTS, '/admin/publications', { publishAt: new Date().toISOString(), reason: 'should be refused' });
    expect(refused.status).toBe(409);
    expect(refused.body.reasons.join(' ')).toMatch(/provisional/);
    // Restore a final key so later runs can publish.
    const f = (await api(SCORE, '/keys/1/revisions', { status: 'final', reason: 'final answer key, shift 1' })).body;
    await waitFor('final run done', async () => (await api(SCORE, `/rescore-runs/${f.runId}`)).body.step === 'completed', 300_000);
    expect(keys.length).toBeGreaterThan(0);
  }, 900_000);
});
