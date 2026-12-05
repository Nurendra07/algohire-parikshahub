// Scenario 15: "Attendance from a centre arrives hours late and out of order,
// because the centre was offline. A sheet uploaded for a candidate marked
// absent is flagged, not scored."
import { describe, expect, it } from 'vitest';
import { api, SEED, waitFor } from './helpers.ts';

const SCAN = process.env.SCANNING_URL;
const SCORE = process.env.SCORING_URL;
const HUB = process.env.SIM_HUB_URL;

describe.skipIf(!SCAN || !SCORE || !HUB)('scenario 15: late, out-of-order attendance; absent candidates are not scored', () => {
  const R = 4_000_000 + (SEED % 90_000) * 10; // roll numbers no other test uses
  const sheet = (n: number) => api(SCORE, `/sheets/SH-1-${n}`);
  const at = (h: number) => new Date(Date.UTC(2027, 0, 10, 4 + h, 0, 0)).toISOString(); // centre clock, exam day

  it('newest centre record wins, absent sheets are flagged (before or after upload), and never normalised', async () => {
    // 1. The sheets of 30 candidates arrive (shift 1).
    const up = (await api(HUB, '/admin/upload', { hubId: 'hub-15', seed: R, sheets: 30, startApplicationNo: R, shift: 1 })).body;
    await waitFor('ingested', async () => (await api(SCAN, `/uploads/${up.uploadId}`)).body.status === 'ingested', 120_000);
    await waitFor('sheets reached scoring', async () => (await sheet(R + 29)).status === 200, 60_000);

    // 2. The centre comes back online hours later. Its NEWER batch arrives first...
    const newer = { centreId: 900, records: [
      ...[0, 1, 2, 3, 4].map((i) => ({ applicationNo: R + i, shift: 1, status: 'present' as const, recordedAt: at(2) })),
      { applicationNo: R + 5, shift: 1, status: 'absent' as const, recordedAt: at(2) },
      { applicationNo: R + 7, shift: 2, status: 'present' as const, recordedAt: at(2) }, // sat shift 2, sheet says shift 1
    ] };
    const r1 = (await api(SCORE, '/attendance', newer)).body;
    expect(r1.applied).toBe(7);
    // ...then an OLDER batch: R+0's stale "absent" must not overwrite "present"; R+6 is new.
    const older = { centreId: 900, records: [
      { applicationNo: R + 0, shift: 1, status: 'absent' as const, recordedAt: at(1) },
      { applicationNo: R + 6, shift: 1, status: 'absent' as const, recordedAt: at(1) },
    ] };
    const r2 = (await api(SCORE, '/attendance', older)).body;
    expect(r2).toMatchObject({ applied: 1, ignoredAsOlderOrDuplicate: 1 });
    // ...and the newer batch is delivered AGAIN: nothing changes.
    expect((await api(SCORE, '/attendance', newer)).body).toMatchObject({ applied: 0, ignoredAsOlderOrDuplicate: 7 });

    expect((await api(SCORE, `/attendance/${R}`)).body.status).toBe('present');
    expect((await sheet(R)).body.status).toBe('read');
    expect((await sheet(R + 5)).body).toMatchObject({ status: 'flagged', flagReason: 'marked_absent' });
    expect((await sheet(R + 6)).body).toMatchObject({ status: 'flagged', flagReason: 'marked_absent' });
    expect((await sheet(R + 7)).body).toMatchObject({ status: 'flagged', flagReason: 'shift_mismatch' });

    // 3. Attendance first, sheet later: a candidate already marked absent uploads a sheet.
    const late = R + 50;
    await api(SCORE, '/attendance', { centreId: 900, records: [{ applicationNo: late, shift: 1, status: 'absent', recordedAt: at(3) }] });
    const up2 = (await api(HUB, '/admin/upload', { hubId: 'hub-15', seed: late, sheets: 1, startApplicationNo: late, shift: 1 })).body;
    await waitFor('late sheet ingested', async () => (await api(SCAN, `/uploads/${up2.uploadId}`)).body.status === 'ingested', 120_000);
    const lateSheet = await waitFor('late sheet in scoring', async () => {
      const r = await sheet(late);
      return r.status === 200 ? r.body : null;
    }, 60_000);
    expect(lateSheet).toMatchObject({ status: 'flagged', flagReason: 'marked_absent' });
    expect(lateSheet.scores).toEqual([]); // flagged on arrival: never scored

    // 4. A correcting record (newer, "present") restores R+6's sheet.
    await api(SCORE, '/attendance', { centreId: 900, records: [{ applicationNo: R + 6, shift: 1, status: 'present', recordedAt: at(4) }] });
    expect((await sheet(R + 6)).body.status).toBe('read');

    // 5. The next normalisation leaves the flagged sheets out.
    for (const p of (await api(SCORE, '/review')).body as { sheetId: string; marks: string }[]) {
      await api(SCORE, `/review/${p.sheetId}`, { marks: p.marks.replace(/\?/g, 'A'), reviewer: 'test-examiner' });
    }
    const before = (await api(SCORE, '/normalisations/latest')).body.version;
    await api(SCORE, '/admin/normalise', { reason: 'attendance received' });
    const norm = await waitFor('a new normalisation', async () => {
      const n = (await api(SCORE, '/normalisations/latest')).body;
      return n.version > before ? n : null;
    }, 300_000);
    const inNorm = async (n: number) => (await api(SCORE, `/candidates/${n}/marks`)).body?.history?.some((h: any) => h.normVersion === norm.version) ?? false;
    expect(await inNorm(R)).toBe(true);
    expect(await inNorm(R + 6)).toBe(true); // restored
    expect(await inNorm(R + 5)).toBe(false); // absent
    expect(await inNorm(R + 7)).toBe(false); // shift mismatch
    expect(await inNorm(late)).toBe(false); // absent before upload

    const inv = (await api(SCORE, '/admin/invariants')).body;
    expect(inv.flaggedNotScored.flaggedSheetsInLaterNormalisations).toEqual([]);
    expect(inv.ok).toBe(true);
  }, 600_000);
});
