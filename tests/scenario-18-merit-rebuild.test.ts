// Scenario 18: "The merit list is deleted. It is rebuilt from the system's own
// history and matches the published one exactly."
// History = the immutable normalisation version a revision was built from
// (scoring's versioned marks) + candidates' dates of birth. A merit hash
// recorded at publication proves the rebuilt list is identical.
import { describe, expect, it } from 'vitest';
import { api, waitFor } from './helpers.ts';

const SCORE = process.env.SCORING_URL;
const RESULTS = process.env.RESULTS_URL;
const LOOKUP = process.env.RESULTS_API_URL;
const APPS = process.env.APPLICATIONS_URL;

describe.skipIf(!SCORE || !RESULTS || !LOOKUP || !APPS)('scenario 18: delete the merit list, rebuild it from history', () => {
  it('the rebuilt merit list matches the published one exactly', async () => {
    // 1. A fresh published revision (so it carries a merit hash).
    for (const p of (await api(SCORE, '/review')).body as { sheetId: string; marks: string }[]) {
      await api(SCORE, `/review/${p.sheetId}`, { marks: p.marks.replace(/\?/g, 'A'), reviewer: 'test-examiner' });
    }
    const prev = (await api(SCORE, '/normalisations/latest')).body.version;
    await api(SCORE, '/admin/normalise', { reason: 'before publication (scenario 18)' });
    const norm = await waitFor('a normalisation that passes the gate', async () => {
      const n = (await api(SCORE, '/normalisations/latest')).body;
      if (n.version <= prev) return null;
      return (await api(SCORE, `/normalisations/${n.version}/readiness`)).body.ready ? n : null;
    }, 300_000);
    const now = new Date((await api(RESULTS, '/admin/clock')).body.now);
    const pub = (await api(RESULTS, '/admin/publications', { normVersion: norm.version, publishAt: new Date(now.getTime() - 60_000).toISOString(), reason: 'Result (scenario 18)' })).body;
    const N = pub.revision as number;
    const published = await waitFor(`revision ${N} ready`, async () => {
      const r = (await api(RESULTS, `/admin/publications/${N}`)).body;
      return r.status === 'ready' ? r : null;
    }, 300_000);
    expect(published.meritHash).toMatch(/^[0-9a-f]{64}$/);

    // Snapshot what the world sees: top of the merit list + one candidate's lookup.
    const top = (await api(RESULTS, `/admin/publications/${N}/merit?limit=200`)).body;
    const cand = top.find((r: any) => r.applicationNo <= 900_000);
    const [p] = (await api(APPS, '/applications/lookup-by-no', { nos: [cand.applicationNo] })).body;
    // results-api re-checks which revision is live every 250 ms.
    const lookupBefore = await waitFor('revision N live', async () => {
      const b = (await api(LOOKUP, `/results/${cand.applicationNo}?dob=${p.dob}`)).body;
      return b.revision === N ? b : null;
    }, 10_000);

    // 2. The merit list is deleted (Postgres entries and the Redis read model).
    const del = (await api(RESULTS, `/admin/publications/${N}/delete-merit`, {})).body;
    expect(del.deletedEntries).toBe(published.entries);
    expect((await api(RESULTS, `/admin/publications/${N}/merit?limit=5`)).body).toEqual([]);
    await waitFor('revision N gone from lookups', async () => (await api(LOOKUP, `/results/${cand.applicationNo}?dob=${p.dob}`)).body.revision !== N, 10_000);

    // 3. Rebuilt from history: identical, proven by the hash recorded at publication.
    const rebuilt = (await api(RESULTS, `/admin/publications/${N}/rebuild`, {})).body;
    expect(rebuilt).toMatchObject({ revision: N, entries: published.entries, matches: true });
    expect(rebuilt.rebuiltHash).toBe(published.meritHash);
    expect((await api(RESULTS, `/admin/publications/${N}/merit?limit=200`)).body).toEqual(top);
    await waitFor('lookups serve revision N again', async () => (await api(LOOKUP, `/results/${cand.applicationNo}?dob=${p.dob}`)).body.revision === N, 10_000);
    const lookupAfter = (await api(LOOKUP, `/results/${cand.applicationNo}?dob=${p.dob}`)).body;
    expect({ ...lookupAfter, publishedAt: undefined }).toEqual({ ...lookupBefore, publishedAt: undefined });

    expect((await api(RESULTS, '/admin/invariants')).body.ok).toBe(true);
  }, 900_000);
});
