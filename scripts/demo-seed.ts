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
const HUB = process.env.SIM_HUB_URL;
const SCAN = process.env.SCANNING_URL;
const RESULTS = process.env.RESULTS_URL;
const CARDS = process.env.ADMITCARDS_URL;
/** Live demo content: sheets for the first N seated candidates, final keys, a published result. */
const DEMO_SHEETS = Number(process.env.DEMO_SHEETS ?? 0);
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
  if (DEMO_SHEETS > 0 && HUB && SCAN && RESULTS && CARDS) await liveContent();
  log('demo data ready');
}

/**
 * So that live candidates have the whole journey (admit card, marks, result):
 * upload sheets for the first DEMO_SHEETS seated candidates in their own
 * shifts, release their admit cards, finalise every key, normalise and
 * publish a result revision. Skipped if a result is already published.
 */
async function liveContent() {
  const pubs = (await api(RESULTS!, '/admin/publications')).body as any[];
  if (pubs.length > 0) return log('a result is already published; live content exists');
  const runs = (await api(ALLOC, '/allocation/runs')).body as any[];
  const cur = runs.find((r) => r.isCurrent);
  const seats: { applicationId: string; shift: number }[] = [];
  for (let after: string | null = null; seats.length < DEMO_SHEETS; ) {
    const page: any = (await api(ALLOC, `/allocation/runs/${cur.id}/assignments?limit=5000${after ? `&after=${after}` : ''}`)).body;
    if (!page.items.length) break;
    seats.push(...page.items.slice(0, DEMO_SHEETS - seats.length));
    if (!page.next) break;
    after = page.next;
  }
  const people = (await api(APP, '/applications/lookup', { ids: seats.map((s) => s.applicationId) })).body as { id: string; applicationNo: number }[];
  const no = new Map(people.map((p) => [p.id, p.applicationNo]));
  log(`live content: ${seats.length} candidates get sheets, admit cards and a result`);

  await api(CARDS!, '/admin/card-runs', { limit: seats.length }); // their admit cards (from the first ids)

  const uploads: string[] = [];
  for (const shift of [1, 2, 3]) {
    const nos = seats.filter((s) => s.shift === shift).map((s) => no.get(s.applicationId)!).filter(Boolean);
    if (!nos.length) continue;
    const r = (await api(HUB!, '/admin/upload', { hubId: `hub-demo-${shift}`, seed: 4200 + shift, shift, applicationNos: nos, unreadableRate: 0 })).body;
    if (r.uploadId) uploads.push(r.uploadId);
  }
  for (const id of uploads) {
    for (;;) {
      if ((await api(SCAN!, `/uploads/${id}`)).body.status === 'ingested') break;
      await sleep(3_000);
    }
  }
  await sleep(10_000); // let scoring receive the sheets
  for (const shift of [1, 2, 3]) {
    const keys = (await api(SCORE, `/keys/${shift}`)).body as any[];
    if (keys.length && keys[keys.length - 1].status !== 'final') {
      const r = (await api(SCORE, `/keys/${shift}/revisions`, { status: 'final', reason: `final answer key, shift ${shift}` })).body;
      for (;;) {
        if ((await api(SCORE, `/rescore-runs/${r.runId}`)).body.step === 'completed') break;
        await sleep(3_000);
      }
    }
  }
  const before = (await api(SCORE, '/normalisations/latest')).body?.version ?? 0;
  await api(SCORE, '/admin/normalise', { reason: 'after final keys (demo)' });
  let norm: any;
  for (;;) {
    norm = (await api(SCORE, '/normalisations/latest')).body;
    if (norm?.version > before && (await api(SCORE, `/normalisations/${norm.version}/readiness`)).body.ready) break;
    await sleep(3_000);
  }
  const now = new Date((await api(RESULTS!, '/admin/clock')).body.now);
  const pub = (await api(RESULTS!, '/admin/publications', { normVersion: norm.version, publishAt: new Date(now.getTime() - 60_000).toISOString(), reason: 'Final result' })).body;
  log(`result revision ${pub.revision} published for the demo`);
}

main().catch((err) => {
  console.error('[demo-seed] failed:', err);
  process.exit(1);
});
