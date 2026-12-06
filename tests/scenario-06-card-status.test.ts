// Scenario 6: "Candidates keep asking 'where is my card?' while cards are being
// generated." The status endpoint answers from the card table while workers
// render PDFs: a queued candidate sees how many cards are ahead of them, that
// number only goes down, and the PDF is refused (409) until the card is ready.
import { describe, expect, it } from 'vitest';
import { api, rng, sleep, waitFor } from './helpers.ts';

const ALLOC = process.env.ALLOCATION_URL;
const CARDS = process.env.ADMITCARDS_URL;

type Status = { status: string; aheadOfYou?: number; cardId?: string };

describe.skipIf(!ALLOC || !CARDS)('scenario 6: "where is my card?" during a release', () => {
  async function ensurePublishedAllocation() {
    const runs = (await api(ALLOC, '/allocation/runs')).body as any[];
    if (runs.some((r) => r.isCurrent)) return;
    const { body } = await api(ALLOC, '/allocation/runs', { publish: true });
    await waitFor('published allocation', async () => (await api(ALLOC, `/allocation/runs/${body.runId}`)).body.status === 'completed', 600_000);
  }

  it('a queued candidate sees a falling queue position, then the PDF; never a PDF early', async () => {
    await ensurePublishedAllocation();

    // Release a fresh window of 2,000 candidates (8 chunks of 250).
    const after = rng(6).uuid();
    const start = await waitFor('admit cards know the published allocation', async () => {
      const r = await api(CARDS, '/admin/card-runs', { afterApplicationId: after, limit: 2_000 });
      return r.status === 202 ? r.body : null;
    }, 60_000);

    // Watch candidates at the END of the window: they sit in the last chunk,
    // so they are still queued while the earlier chunks are generated.
    const window = (await api(ALLOC, `/allocation/runs/${start.allocationRunId}/assignments?after=${after}&limit=2000`)).body.items as { applicationId: string }[];
    const watched = window.slice(-5).map((a) => a.applicationId);
    expect(watched.length).toBe(5);

    const seen = new Map<string, Status[]>(watched.map((id) => [id, []]));
    let pdfRefusedWhileQueued = 0;
    const end = Date.now() + 600_000;
    for (;;) {
      let allReady = true;
      for (const id of watched) {
        const s = (await api<Status>(CARDS, `/admit-cards/candidates/${id}`)).body;
        seen.get(id)!.push(s);
        if (s.status === 'queued') {
          allReady = false;
          expect(typeof s.aheadOfYou).toBe('number');
          // Before ready, the PDF is refused, never served half-made.
          const pdf = await fetch(`${CARDS}/admit-cards/candidates/${id}/pdf`);
          await pdf.arrayBuffer();
          // The card may turn ready between the two calls; then a 200 is fine.
          if (pdf.status !== 200) {
            expect(pdf.status).toBe(409);
            pdfRefusedWhileQueued++;
          }
        } else if (s.status !== 'ready') allReady = false; // not_released: still planning
      }
      if (allReady) break;
      if (Date.now() > end) throw new Error('timed out waiting for the watched cards to be ready');
      await sleep(200);
    }

    // At least one watched candidate was observed queued (with a position), then ready.
    const queuedThenReady = watched.filter((id) => {
      const h = seen.get(id)!;
      return h.some((s) => s.status === 'queued') && h[h.length - 1]!.status === 'ready';
    });
    expect(queuedThenReady.length).toBeGreaterThan(0);
    expect(pdfRefusedWhileQueued).toBeGreaterThan(0);

    for (const id of queuedThenReady) {
      const h = seen.get(id)!;
      // Once queued, the answer is only ever queued or ready: never back to not released.
      const first = h.findIndex((s) => s.status === 'queued');
      const tail = h.slice(first);
      for (const s of tail) expect(['queued', 'ready']).toContain(s.status);
      // Once ready, it stays ready.
      const firstReady = tail.findIndex((s) => s.status === 'ready');
      for (const s of tail.slice(firstReady)) expect(s.status).toBe('ready');
      // The queue position never goes up.
      const positions = tail.filter((s) => s.status === 'queued').map((s) => s.aheadOfYou!);
      for (let i = 1; i < positions.length; i++) expect(positions[i]!).toBeLessThanOrEqual(positions[i - 1]!);
      console.log(`candidate ${id.slice(0, 8)}: queue positions ${positions[0]} -> ${positions[positions.length - 1]} over ${positions.length} polls, then ready`);

      // Ready: the PDF is served.
      const pdf = await fetch(`${CARDS}/admit-cards/candidates/${id}/pdf`);
      expect(pdf.status).toBe(200);
      expect(pdf.headers.get('content-type')).toBe('application/pdf');
      expect((await pdf.arrayBuffer()).byteLength).toBeGreaterThan(1_000);
    }

    // The run itself finishes with no gaps and no duplicates.
    const run = await waitFor('card run completed', async () => {
      const r = (await api(CARDS, `/admin/card-runs/${start.cardRunId}`)).body;
      return r.status === 'completed' ? r : null;
    }, 600_000);
    const inv = (await api(CARDS, `/admin/invariants?cardRunId=${start.cardRunId}`)).body;
    expect(inv.noGaps).toEqual({ completed: true, stillQueued: 0 });
    expect(inv.noDuplicates.candidatesWithTwoValidCards).toEqual([]);
    expect(inv.storage.missingObjects).toEqual([]);
    expect(inv.counts.ready).toBe(run.total);
    expect(inv.ok).toBe(true);
  }, 900_000);
});
