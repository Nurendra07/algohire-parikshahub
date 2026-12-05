// Demo data, created by `docker compose up` (the one-shot `demo-seed`
// container). Idempotent: each step is skipped if already done, so it is safe
// on every start.
//   1. 450 centres and their seat rows
//   2. DEMO_APPLICANTS applicants (default 9 lakh), from a fixed seed
//   3. wait until allocation has received them all, then publish an allocation
//   4. provisional answer keys for the 3 shifts
// Everything goes through the services' own APIs. No database is touched directly.
import { prng } from '@ph/shared';

const APP = process.env.APPLICATIONS_URL!;
const ALLOC = process.env.ALLOCATION_URL!;
const SCORE = process.env.SCORING_URL!;
const N = Number(process.env.DEMO_APPLICANTS ?? 900_000);
const SEED = Number(process.env.DEMO_SEED ?? 42);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function api(base: string, path: string, body?: unknown) {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(`${base}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: r.status, body: (await r.json()) as any };
    } catch (err) {
      if (i > 60) throw err;
      await sleep(2_000); // the service may still be starting
    }
  }
}
const log = (m: string) => console.log(`[demo-seed] ${new Date().toISOString()} ${m}`);

async function main() {
  if ((await api(ALLOC, '/allocation/stats')).body.seats === 0) {
    log('seeding 450 centres...');
    log(JSON.stringify((await api(ALLOC, '/admin/seed-centres', { seed: SEED, expectedCandidates: N })).body));
  } else log('centres already present');

  const have = (await api(APP, '/admin/stats')).body.applications as number;
  if (have < N) {
    log(`seeding ${N} applicants (have ${have})...`);
    await api(APP, '/admin/seed', { count: N, seed: SEED });
    for (;;) {
      const s = (await api(APP, '/admin/seed')).body;
      if (s.state === 'done') break;
      if (s.state === 'failed') throw new Error(s.error);
      log(`applicants inserted: ${s.inserted}/${N}`);
      await sleep(15_000);
    }
  } else log(`applicants already present (${have})`);

  // Allocation receives applicants as events; wait until it has (nearly) all of them.
  for (;;) {
    const c = (await api(ALLOC, '/allocation/stats')).body.candidates as number;
    if (c >= N) break;
    log(`allocation has received ${c}/${N} applicants...`);
    await sleep(15_000);
  }
  const runs = (await api(ALLOC, '/allocation/runs')).body as any[];
  if (!runs.some((r) => r.isCurrent)) {
    log('publishing an allocation run...');
    const { body } = await api(ALLOC, '/allocation/runs', { publish: true });
    for (;;) {
      const r = (await api(ALLOC, `/allocation/runs/${body.runId}`)).body;
      if (r.status === 'completed') {
        log(`allocation published: ${r.allocated} seated in ${r.durationMs} ms, hash ${r.resultHash.slice(0, 12)}`);
        break;
      }
      if (r.status === 'failed') throw new Error(r.error);
      await sleep(5_000);
    }
  } else log('an allocation is already published');

  for (const shift of [1, 2, 3]) {
    if ((await api(SCORE, `/keys/${shift}`)).body.length > 0) continue;
    const r = prng(1000 + shift);
    const answers = Array.from({ length: 150 }, () => 'ABCD'[r.int(0, 3)]!);
    await api(SCORE, '/keys', { shift, answers, reason: 'provisional key (demo)' });
    log(`provisional key published for shift ${shift}`);
  }
  log('demo data ready');
}

main().catch((err) => {
  console.error('[demo-seed] failed:', err);
  process.exit(1);
});
