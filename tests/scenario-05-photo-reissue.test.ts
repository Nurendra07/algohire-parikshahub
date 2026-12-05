// Scenario 5: "A candidate updates their photo after their card was generated.
// Only their card is regenerated, and it jumps ahead of the bulk run."
import { describe, expect, it } from 'vitest';
import { api, rng, waitFor } from './helpers.ts';

const ALLOC = process.env.ALLOCATION_URL;
const CARDS = process.env.ADMITCARDS_URL;
const APPS = process.env.APPLICATIONS_URL;
// A real 1x1 PNG, so the reissued PDF embeds an actual image.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

describe.skipIf(!ALLOC || !CARDS || !APPS)('scenario 5: a photo update reissues one card ahead of the bulk run', () => {
  it('reissues only that card, at urgent priority, while the bulk run is still generating', async () => {
    const run = ((await api(ALLOC, '/allocation/runs')).body as any[]).find((r) => r.isCurrent);
    expect(run).toBeTruthy();

    // 1. Candidate X gets a card (a one-card release).
    const afterX = rng(5).uuid();
    const x = (await api(ALLOC, `/allocation/runs/${run.id}/assignments?after=${afterX}&limit=1`)).body.items[0];
    const small = (await api(CARDS, '/admin/card-runs', { afterApplicationId: afterX, limit: 1 })).body;
    await waitFor('X card ready', async () => (await api(CARDS, `/admin/card-runs/${small.cardRunId}`)).body.status === 'completed', 120_000);
    const before = (await api(CARDS, `/admit-cards/candidates/${x.applicationId}`)).body;
    expect(before.status).toBe('ready');

    // 2. A bulk release of 8,000 other cards starts.
    const bulk = (await api(CARDS, '/admin/card-runs', { afterApplicationId: rng(55).uuid(), limit: 8_000 })).body;
    await waitFor('bulk run generating', async () => {
      const b = (await api(CARDS, `/admin/card-runs/${bulk.cardRunId}`)).body;
      return b.status === 'generating' && (b.counts.ready ?? 0) > 0;
    }, 120_000);

    // 3. X uploads a new photo mid-run.
    const r = await fetch(`${APPS}/applications/${x.applicationId}/photo`, { method: 'POST', headers: { 'content-type': 'image/png' }, body: new Uint8Array(PNG) });
    expect(r.status).toBe(200);

    // 4. X's card is reissued (next version) while the bulk run is still going.
    const after = await waitFor('X card reissued', async () => {
      const c = (await api(CARDS, `/admit-cards/candidates/${x.applicationId}`)).body;
      return c.version === before.version + 1 && c.status === 'ready' ? c : null;
    }, 120_000);
    const bulkThen = (await api(CARDS, `/admin/card-runs/${bulk.cardRunId}`)).body;
    expect(bulkThen.status).toBe('generating'); // it jumped ahead
    expect(bulkThen.counts.queued ?? 0).toBeGreaterThan(0);

    // 5. Old card INVALID everywhere (QR check), new one VALID; the PDF has the photo.
    const oldQr = (await api(CARDS, `/verify/${before.cardId}`)).body;
    expect(oldQr).toMatchObject({ result: 'INVALID', reason: 'photo_updated' });
    expect((await api(CARDS, `/verify/${after.cardId}`)).body.result).toBe('VALID');
    const pdf = Buffer.from(await (await fetch(`${CARDS}/admit-cards/candidates/${x.applicationId}/pdf`)).arrayBuffer());
    expect(pdf.includes(Buffer.from('/Subtype /Image'))).toBe(true);

    // 6. Only X was reissued: exactly one new version. The bulk run still completes cleanly.
    expect(after.version).toBe(before.version + 1);
    await waitFor('bulk run completed', async () => (await api(CARDS, `/admin/card-runs/${bulk.cardRunId}`)).body.status === 'completed', 600_000);
    const inv = (await api(CARDS, `/admin/invariants?cardRunId=${bulk.cardRunId}`)).body;
    expect(inv.ok).toBe(true);
    console.log(`reissued X (v${before.version} -> v${after.version}) while the bulk run had ${bulkThen.counts.queued} cards still queued`);
  }, 900_000);
});
