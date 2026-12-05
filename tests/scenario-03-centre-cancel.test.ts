// Scenario 3: "A centre cancels three days before the exam. Its candidates are
// moved without disturbing anyone else who does not need to move, their admit
// cards are reissued, their old cards show as invalid, and each is notified once."
import { describe, expect, it } from 'vitest';
import { api, rng, waitFor } from './helpers.ts';

const ALLOC = process.env.ALLOCATION_URL;
const CARDS = process.env.ADMITCARDS_URL;
const NOTIFY = process.env.NOTIFICATIONS_URL;
const VENDOR = process.env.SIM_MESSAGING_URL;

describe.skipIf(!ALLOC || !CARDS || !NOTIFY || !VENDOR)('scenario 3: a centre cancels; only its candidates move', () => {
  it('moves only that centre, reissues those cards, invalidates the old ones, notifies each once', async () => {
    await api(VENDOR, '/admin/reset', {});
    const current = ((await api(ALLOC, '/allocation/runs')).body as any[]).find((r) => r.isCurrent);
    expect(current).toBeTruthy();

    // 1. A centre of about 900 candidates (300 seats x 3 shifts), chosen by the seed.
    const centres = ((await api(ALLOC, '/allocation/centres')).body as any[]).filter((c) => c.status === 'active');
    const small = centres.filter((c) => c.seatsPerShift === 300);
    const pick = (small.length ? small : centres.sort((a, b) => a.seatsPerShift - b.seatsPerShift).slice(0, 10))[rng(3).int(0, Math.max(0, (small.length || 10) - 1))];
    const centreId = pick.id as number;

    // 2. Its admit cards are released (and generated) before the cancellation.
    const rel = (await api(CARDS, '/admin/card-runs', { centreId })).body;
    const released = await waitFor('cards for the centre generated', async () => {
      const r = (await api(CARDS, `/admin/card-runs/${rel.cardRunId}`)).body;
      return r.status === 'completed' ? r : null;
    }, 600_000);
    const inCentre = (await api(ALLOC, `/allocation/runs/${current.id}/assignments?centreId=${centreId}&limit=5000`)).body.items as any[];
    expect(inCentre.length).toBeGreaterThan(0);
    const sample = inCentre.filter((_, i) => i % Math.max(1, Math.floor(inCentre.length / 25)) === 0);
    const oldCards = new Map<string, any>();
    for (const a of sample) oldCards.set(a.applicationId, (await api(CARDS, `/admit-cards/candidates/${a.applicationId}`)).body);

    // 3. The centre cancels.
    const am = (await api(ALLOC, `/admin/centres/${centreId}/cancel`, { reason: 'centre_cancelled' })).body;
    const amended = await waitFor('amendment run completed', async () => {
      const r = (await api(ALLOC, `/allocation/runs/${am.runId}`)).body;
      if (r.status === 'failed') throw new Error(r.error);
      return r.status === 'completed' ? r : null;
    }, 600_000);
    expect(amended.isCurrent).toBe(true);

    // 4. Only its candidates moved; all were re-seated; invariants 2 and 3 still hold.
    const inv = (await api(ALLOC, `/admin/invariants?runId=${am.runId}`)).body;
    expect(inv.amendment.othersMoved).toEqual([]);
    expect(inv.amendment.stillInCancelledCentre).toEqual([]);
    expect(inv.invariant2).toEqual({ overfilledCentreShifts: [], seatsUsedTwice: [] });
    expect(inv.invariant3).toEqual({ candidatesWithoutExactlyOneSeat: [] });
    const moves = (await api(ALLOC, `/admin/runs/${am.runId}/moves`)).body;
    expect(moves.unplaced).toBe(0);
    const movedCandidates = moves.items.filter((m: any) => m.role === 'candidate').length;
    expect(movedCandidates).toBe(inCentre.length);

    // 5. Their cards are reissued (new centre, next version); the old cards show INVALID.
    for (const [appId, old] of oldCards) {
      const now = await waitFor(`card reissued for ${appId}`, async () => {
        const c = (await api(CARDS, `/admit-cards/candidates/${appId}`)).body;
        return c.version === old.version + 1 && c.status === 'ready' ? c : null;
      }, 300_000);
      expect(now.centre).not.toBe(old.centre);
      expect((await api(CARDS, `/verify/${old.cardId}`)).body).toMatchObject({ result: 'INVALID', reason: 'centre_cancelled' });
      expect((await api(CARDS, `/verify/${now.cardId}`)).body.result).toBe('VALID');
    }

    // 6. Each moved candidate is notified once (reached on some channel; never twice on one).
    const [campaign] = (await api(NOTIFY, `/admin/campaigns?messageKey=centre-change-${am.runId}`)).body as any[];
    await waitFor('every moved candidate notified', async () => {
      const c = (await api(NOTIFY, `/admin/campaigns/${campaign.id}`)).body;
      return c.recipients === movedCandidates && c.status === 'completed' && c.reached === movedCandidates ? c : null;
    }, 300_000);
    expect((await api(VENDOR, '/admin/stats')).body.phonesReceivingDuplicates).toBe(0);
    expect((await api(NOTIFY, `/admin/invariants?campaignId=${campaign.id}`)).body.ok).toBe(true);
    expect((await api(CARDS, '/admin/invariants')).body.noDuplicates.candidatesWithTwoValidCards).toEqual([]);
    console.log(`centre ${centreId} cancelled: ${movedCandidates} candidates moved (others untouched), ${released.total} cards reissued, each notified once`);
  }, 1_500_000);
});
