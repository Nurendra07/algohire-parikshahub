// Scenario 4: "Admit card generation runs in the background. A worker is
// killed halfway, and the run finishes with no gaps and no duplicates."
// The kill is a real process exit (exit 137) in the middle of a chunk,
// triggered by a one-shot fault switch; Docker restarts the container and
// BullMQ hands the unfinished chunk to a worker again.
import { Redis } from 'ioredis';
import { afterAll, describe, expect, it } from 'vitest';
import { api, rng, sleep, urls, waitFor } from './helpers.ts';

const ALLOC = process.env.ALLOCATION_URL;
const CARDS = process.env.ADMITCARDS_URL;

describe.skipIf(!ALLOC || !CARDS)('scenario 4: admit cards survive a killed worker', () => {
  const redis = new Redis(process.env.REDIS_URL!);
  afterAll(() => redis.disconnect());

  async function ensurePublishedAllocation() {
    const runs = (await api(ALLOC, '/allocation/runs')).body as any[];
    if (runs.some((r) => r.isCurrent)) return;
    const { body } = await api(ALLOC, '/allocation/runs', { publish: true });
    await waitFor('published allocation', async () => (await api(ALLOC, `/allocation/runs/${body.runId}`)).body.status === 'completed', 600_000);
  }

  it('a worker dies mid-chunk; the run still completes with no gaps and no duplicates', async () => {
    expect(urls.applications).toBeTruthy();
    await ensurePublishedAllocation();

    // Arm the fault: the worker that generates the 300th card from now exits hard.
    await api(CARDS, '/admin/faults', { crashAfter: 300 });

    // Release cards for a window of 2,000 candidates (a fresh window each run).
    const start = await waitFor('admit cards know the published allocation', async () => {
      const r = await api(CARDS, '/admin/card-runs', { afterApplicationId: rng(4).uuid(), limit: 2_000 });
      return r.status === 202 ? r.body : null;
    }, 60_000);

    const run = await waitFor(
      'card run completed',
      async () => {
        const r = (await api(CARDS, `/admin/card-runs/${start.cardRunId}`)).body;
        return r.status === 'completed' ? r : null;
      },
      600_000,
    );

    // The crash really happened: the one-shot fault was consumed.
    expect(await redis.exists('fault:admitcards:crash_after')).toBe(0);

    const inv = (await api(CARDS, `/admin/invariants?cardRunId=${start.cardRunId}`)).body;
    expect(inv.noGaps).toEqual({ completed: true, stillQueued: 0 });
    expect(inv.noDuplicates.candidatesWithTwoValidCards).toEqual([]);
    expect(inv.storage.missingObjects).toEqual([]);
    expect(inv.counts.ready).toBe(run.total);
    expect(inv.ok).toBe(true);
    console.log(`card run: ${run.total} cards in ${run.durationMs} ms including a worker crash`);

    // A generated card checks out as VALID through its QR endpoint.
    const sample = (await api(ALLOC, `/allocation/runs/${run.allocationRunId}/assignments?after=${run.afterApplicationId}&limit=1`)).body.items[0];
    const mine = (await api(CARDS, `/admit-cards/candidates/${sample.applicationId}`)).body;
    expect(mine.status).toBe('ready');
    const qr = (await api(CARDS, `/verify/${mine.cardId}`)).body;
    expect(qr.result).toBe('VALID');
    expect(qr.name).toMatch(/\*/); // masked: no personal details on a public check
    const pdf = await fetch(`${CARDS}/admit-cards/candidates/${sample.applicationId}/pdf`);
    expect(pdf.headers.get('content-type')).toBe('application/pdf');
    expect((await pdf.arrayBuffer()).byteLength).toBeGreaterThan(1_000);
    await sleep(0);
  }, 900_000);
});
