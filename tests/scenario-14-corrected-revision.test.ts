// Scenario 14: "After publication, one shift's normalisation is found to be
// wrong. A corrected revision is published, ranks change, and every affected
// department is notified, including one whose endpoint is down for a day."
import { afterAll, describe, expect, it } from 'vitest';
import { api, waitFor } from './helpers.ts';

const SCORE = process.env.SCORING_URL;
const RESULTS = process.env.RESULTS_URL;
const LOOKUP = process.env.RESULTS_API_URL;
const DEPT = process.env.SIM_DEPARTMENT_URL;

describe.skipIf(!SCORE || !RESULTS || !LOOKUP || !DEPT)('scenario 14: corrected revision; departments told, even one that was down', () => {
  afterAll(async () => {
    await api(DEPT, '/admin/up', {});
    await api(RESULTS, '/admin/clock', { now: null });
  });

  async function normaliseAndPublish(reason: string, faultyShift?: number) {
    for (const p of (await api(SCORE, '/review')).body as { sheetId: string; marks: string }[]) {
      await api(SCORE, `/review/${p.sheetId}`, { marks: p.marks.replace(/\?/g, 'A'), reviewer: 'test-examiner' });
    }
    const prev = (await api(SCORE, '/normalisations/latest')).body.version;
    await api(SCORE, '/admin/normalise', { reason, ...(faultyShift ? { faultyShift } : {}) });
    const norm = await waitFor('normalisation ready to publish', async () => {
      const n = (await api(SCORE, '/normalisations/latest')).body;
      if (n.version <= prev) return null;
      return (await api(SCORE, `/normalisations/${n.version}/readiness`)).body.ready ? n : null;
    }, 300_000);
    const now = new Date((await api(RESULTS, '/admin/clock')).body.now);
    const pub = (await api(RESULTS, '/admin/publications', { normVersion: norm.version, publishAt: new Date(now.getTime() - 60_000).toISOString(), reason })).body;
    return waitFor(`revision ${pub.revision} ready`, async () => {
      const r = (await api(RESULTS, `/admin/publications/${pub.revision}`)).body;
      return r.status === 'ready' ? r : null;
    }, 300_000);
  }
  const notices = async (dept: number) => (await api(RESULTS, `/admin/departments/${dept}/notifications`)).body as any[];

  it('publishes a correction; affected departments are notified once, the downed one a day later', async () => {
    await api(DEPT, '/admin/up', {});
    const depts = (await api(RESULTS, '/admin/departments')).body as any[];
    expect(depts.length).toBeGreaterThanOrEqual(5);

    // 1. The published result used a WRONG normalisation for shift 2.
    const wrong = await normaliseAndPublish('Result (shift 2 normalisation later found wrong)', 2);
    await waitFor('departments told about the wrong revision', async () => {
      for (const d of depts) if (!(await notices(d.id)).some((n) => n.revision === wrong.revision && n.status === 'delivered')) return false;
      return true;
    }, 120_000);

    // 2. Two departments' servers go down; then the corrected revision is published.
    await api(DEPT, '/admin/down', { departments: [1, 3] });
    const corrected = await normaliseAndPublish('Correction: shift 2 normalisation was wrong and has been recomputed');
    expect(corrected.revision).toBe(wrong.revision + 1);
    expect(corrected.changedFromPrevious).toBeGreaterThan(0); // ranks changed

    const affected: number[] = [];
    for (const d of depts) if ((await notices(d.id)).some((n) => n.revision === corrected.revision)) affected.push(d.id);
    expect(affected.length).toBeGreaterThan(0);
    const downAffected: number[] = affected.filter((d) => d === 1 || d === 3);
    expect(downAffected.length).toBeGreaterThan(0); // at least one affected department really is down

    // Reachable affected departments get it at once; the downed ones are retried, not lost.
    for (const d of affected.filter((x) => !downAffected.includes(x))) {
      await waitFor(`dept ${d} told`, async () => (await notices(d)).some((n) => n.revision === corrected.revision && n.status === 'delivered'), 60_000);
    }
    for (const d of downAffected) {
      await waitFor(`dept ${d} retrying`, async () => {
        const n = (await notices(d)).find((x) => x.revision === corrected.revision);
        return n && n.status === 'pending' && n.attempts >= 1 && /503/.test(n.lastError ?? '');
      }, 60_000);
    }

    // 3. A day later the servers are back: the retry (on the platform clock) delivers it.
    await api(DEPT, '/admin/up', {});
    const now = new Date((await api(RESULTS, '/admin/clock')).body.now);
    await api(RESULTS, '/admin/clock', { now: new Date(now.getTime() + 24 * 3600_000).toISOString() });
    for (const d of downAffected) {
      await waitFor(`dept ${d} told after a day`, async () => (await notices(d)).some((n) => n.revision === corrected.revision && n.status === 'delivered'), 120_000);
    }

    // Every affected department received the correction exactly once, signed, with no sequence gap.
    const got = (await api(DEPT, '/admin/received')).body;
    expect(got.rejected).toBe(0); // every signature verified
    for (const d of affected) {
      const g = got.departments.find((x: any) => x.department === d);
      expect(g.items.filter((i: any) => i.revision === corrected.revision)).toHaveLength(1);
      expect(g.gaps).toEqual([]);
    }

    // Candidates see the correction as a new numbered revision with its reason.
    const live = (await api(LOOKUP, '/results')).body;
    expect(live.revision).toBe(corrected.revision);
    expect(live.reason).toMatch(/Correction/);
    expect((await api(RESULTS, '/admin/invariants')).body.ok).toBe(true);
    console.log(`correction r${corrected.revision}: ${corrected.changedFromPrevious} results changed; departments notified ${affected.join(',')} (down for a day: ${downAffected.join(',')})`);
  }, 1_200_000);
});
