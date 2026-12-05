// Scenario 2 against the running system: the allocation service queues a run,
// the allocation WORKER executes it, and the invariants are checked through
// the service's own interface. Then the run is repeated on the same data and
// must produce an identical result hash.
import { describe, expect, it } from 'vitest';
import { api, urls, waitFor } from './helpers.ts';

const ALLOC = process.env.ALLOCATION_URL;

describe.skipIf(!ALLOC)('scenario 2: allocation run through the worker', () => {
  async function runAndWait() {
    const { body } = await api(ALLOC, '/allocation/runs', { publish: false });
    return waitFor(
      `run ${body.runId} completed`,
      async () => {
        const r = (await api(ALLOC, `/allocation/runs/${body.runId}`)).body;
        if (r.status === 'failed') throw new Error(`run failed: ${r.error}`);
        return r.status === 'completed' ? r : null;
      },
      600_000,
    );
  }

  it('no overfill, accessibility met, identical on re-run', async () => {
    const stats = (await api(ALLOC, '/allocation/stats')).body;
    if (stats.seats === 0) await api(ALLOC, '/admin/seed-centres', { seed: 42, expectedCandidates: 900_000 });

    const first = await runAndWait();
    const inv = (await api(ALLOC, `/admin/invariants?runId=${first.id}`)).body;
    expect(inv.invariant2).toEqual({ overfilledCentreShifts: [], seatsUsedTwice: [] });
    expect(inv.invariant3).toEqual({ candidatesWithoutExactlyOneSeat: [] });
    expect(inv.accessibility).toEqual({ notOnGroundFloor: [], scribeSeatMissing: [] });
    expect(inv.ok).toBe(true);

    const second = await runAndWait();
    expect(second.inputHash).toBe(first.inputHash);
    expect(second.resultHash).toBe(first.resultHash);
  }, 1_300_000);
});
