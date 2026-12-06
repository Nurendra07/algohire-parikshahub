// Scenario runner: one command runs a scenario end to end against the RUNNING
// system (with its fault injection), then checks every invariant across all
// services.
//
//   docker compose run --rm runner list
//   docker compose run --rm runner scenario 4 --seed 42
//   docker compose run --rm runner all --seed 42
//   docker compose run --rm runner invariants
//
// Each scenario's steps live in its test file (tests/scenario-NN-*.test.ts),
// so the runner and the test suite can never drift apart. The runner passes
// the seed (SCENARIO_SEED): every random input comes from it.
import { spawnSync } from 'node:child_process';

type Scenario = { n: number; title: string; file: string; faults: string };

const SCENARIOS: Scenario[] = [
  { n: 1, title: 'Payment: gateway timeout, duplicate and hour-late callbacks', file: 'tests/scenario-01-payments.test.ts', faults: 'gateway createDelayMs, duplicateCallbacks, holdLastCallback, dropCallbacks, statusLiesFailedMs' },
  { n: 2, title: 'Allocation for 9 lakh: no overfill, accessibility met, identical re-run', file: 'tests/scenario-02-allocation.test.ts', faults: '(re-run on the same data)' },
  { n: 3, title: 'A centre cancels: only its candidates move; cards reissued; each notified once', file: 'tests/scenario-03-centre-cancel.test.ts', faults: 'centre cancelled after its cards were released' },
  { n: 4, title: 'Admit cards for a release; a worker killed mid-chunk', file: 'tests/scenario-04-admitcards.test.ts', faults: 'worker exits (code 137) after N cards' },
  { n: 5, title: 'Photo update reissues one card ahead of the bulk run', file: 'tests/scenario-05-photo-reissue.test.ts', faults: 'photo changed mid bulk release' },
  { n: 6, title: '"Where is my card?" while cards generate: falling queue position, PDF only when ready', file: 'tests/scenario-06-card-status.test.ts', faults: 'candidates poll status and PDF during a 2,000-card release' },
  { n: 7, title: 'Hub upload breaks and resumes; same batch uploaded twice', file: 'tests/scenario-07-scanning.test.ts', faults: 'breakAfterBytes + torn chunk, duplicate and concurrent uploads, unreadable/corrupt sheets' },
  { n: 8, title: 'Unreadable sheets go to human review; normalisation and publication wait for it', file: 'tests/scenario-08-review-blocks.test.ts', faults: 'scan-hub unreadableRate 0.2; normalise and publish attempted while sheets await review' },
  { n: 11, title: 'A scoring worker crashes during a re-score', file: 'tests/scenario-11-scoring-crash.test.ts', faults: 'scoring worker exits (code 137) after 3,000 sheets' },
  { n: 12, title: 'Results live at the announced minute; lookups from the read model only', file: 'tests/scenario-12-results.test.ts', faults: 'platform clock jumped to the minute; read model wiped and rebuilt; provisional key refused' },
  { n: 13, title: 'Notifications: SMS at 100/s with 2% silent loss, WhatsApp fallback, no duplicates', file: 'tests/scenario-13-notifications.test.ts', faults: 'SMS vendor rate limit 100/s + 2% silent drops; late WhatsApp receipts' },
  { n: 14, title: 'Corrected revision after a wrong normalisation; departments notified, one down for a day', file: 'tests/scenario-14-corrected-revision.test.ts', faults: 'faulty shift-2 normalisation; two department endpoints down; platform clock +1 day' },
  { n: 15, title: 'Late, out-of-order attendance; absent candidates flagged, not scored', file: 'tests/scenario-15-attendance.test.ts', faults: 'newer batch first, older batch later, duplicate batch, absent before upload' },
  { n: 16, title: 'A corrupt sheet blocks nothing, and someone is told', file: 'tests/scenario-16-corrupt-sheet.test.ts', faults: 'corrupt sheets in a batch; a poison event in the live stream' },
  { n: 17, title: 'An event changes shape: v1 and v2 producers and consumers side by side', file: 'tests/scenario-17-event-versions.test.ts', faults: 'legacy v1 ingest worker + new v2 worker on one queue; consumer pinned to v1' },
  { n: 18, title: 'The merit list is deleted and rebuilt from history; it matches exactly', file: 'tests/scenario-18-merit-rebuild.test.ts', faults: 'merit list deleted from Postgres and the read model' },
  { n: 91, title: 'Tracing: one id across HTTP, events and jobs in every service', file: 'tests/tracing.test.ts', faults: '(none: observability)' },
  { n: 90, title: 'Property: invariants 2-3 (allocation, 150 random action sequences) and 4 (uploads, live)', file: 'services/allocation/src/allocation.property.test.ts tests/property-04-uploads.test.ts', faults: 'random sequences: apply/open/cancel/allocate; upload/break+resume/two hubs' },
  { n: 9, title: '12,000 objections filed and paid; upheld ones refunded exactly once', file: 'tests/scenario-09-objections.test.ts', faults: 'a decision sent twice; refunds checked against the gateway ledger' },
  { n: 10, title: 'Revised key: re-score, re-normalise, explain the change', file: 'tests/scenario-10-revised-key.test.ts', faults: 'revised key: 3 answers changed, 1 question dropped; every affected sheet re-scored' },
];

const CHECKS: { name: string; url: string | undefined; path: string; invariants: string }[] = [
  { name: 'payments', url: process.env.PAYMENTS_URL, path: '/admin/invariants', invariants: '1 (fee charged once; refunds once)' },
  { name: 'allocation', url: process.env.ALLOCATION_URL, path: '/admin/invariants', invariants: '2, 3 (+ accessibility)' },
  { name: 'admitcards', url: process.env.ADMITCARDS_URL, path: '/admin/invariants', invariants: '8 (one valid card; no gaps; PDFs stored)' },
  { name: 'scanning', url: process.env.SCANNING_URL, path: '/admin/invariants', invariants: '4 (no sheet lost or recorded twice)' },
  { name: 'scoring', url: process.env.SCORING_URL, path: '/admin/invariants', invariants: '4, 5 (never scored twice; marks traceable)' },
  { name: 'notifications', url: process.env.NOTIFICATIONS_URL, path: '/admin/invariants', invariants: '9 (reached on >= 1 channel; never twice on one)' },
  { name: 'results', url: process.env.RESULTS_URL, path: '/admin/invariants', invariants: '6, 7 (gate passed; numbered revisions with reasons; read model complete)' },
];

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function checkInvariants(): Promise<boolean> {
  console.log('\nInvariant checks (every service, read through its own interface):');
  let allOk = true;
  for (const c of CHECKS) {
    if (!c.url) continue;
    const t0 = performance.now();
    try {
      const r = await fetch(`${c.url}${c.path}`, { signal: AbortSignal.timeout(300_000) });
      const body = (await r.json()) as { ok?: boolean };
      const ok = r.ok && body.ok === true;
      allOk &&= ok;
      console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${c.name.padEnd(11)} invariant ${c.invariants}  (${Math.round(performance.now() - t0)} ms)`);
      if (!ok) console.log(`        ${JSON.stringify(body).slice(0, 600)}`);
    } catch (err) {
      allOk = false;
      console.log(`  FAIL  ${c.name.padEnd(11)} unreachable: ${(err as Error).message}`);
    }
  }
  return allOk;
}

function runScenario(s: Scenario, seed: string): boolean {
  console.log(`\n=== Scenario ${s.n}: ${s.title}\n    seed ${seed}; faults injected: ${s.faults}`);
  const r = spawnSync(process.execPath, ['--max-old-space-size=4096', 'node_modules/vitest/vitest.mjs', 'run', ...s.file.split(' '), '--reporter=verbose'], {
    stdio: 'inherit',
    env: { ...process.env, SCENARIO_SEED: seed },
  });
  return r.status === 0;
}

async function main() {
  const cmd = process.argv[2] ?? 'list';
  const seed = arg('seed') ?? String(Date.now() % 1_000_000_000);

  if (cmd === 'list') {
    console.log('Scenarios:');
    for (const s of SCENARIOS) console.log(`  ${String(s.n).padStart(2)}  ${s.title}\n      faults: ${s.faults}`);
    console.log('\nUsage: runner scenario <n> [--seed N] | runner property [--seed N] | runner all [--seed N] | runner invariants | runner candidates | runner trace <traceId>');
    return;
  }
  if (cmd === 'trace') {
    const id = process.argv[3];
    if (!id) {
      console.error('usage: runner trace <traceId>');
      process.exit(2);
    }
    const { Redis } = await import('ioredis');
    const { readTrace } = await import('@ph/shared');
    const redis = new Redis(process.env.REDIS_URL!);
    const spans = await readTrace(redis, id);
    redis.disconnect();
    if (spans.length === 0) console.log(`no spans for trace ${id} (traces are kept for 1 day)`);
    for (const s of spans) console.log(`${s.at}  ${s.service.padEnd(24)} ${s.kind.padEnd(16)} ${s.name}`);
    return;
  }
  if (cmd === 'candidates') {
    // Demo candidate logins for the web UI (roll number + date of birth).
    const j = async (url: string, body?: unknown) =>
      (await fetch(url, body === undefined ? undefined : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json() as Promise<any>;
    const runs = (await j(`${process.env.ALLOCATION_URL}/allocation/runs`)) as any[];
    const cur = runs.find((r) => r.isCurrent);
    if (!cur) {
      console.log('No published allocation yet (demo-seed is still running?): docker compose logs -f demo-seed');
      return;
    }
    // Prefer candidates with a published result, then anyone with a seat.
    let nos: number[] = [];
    const live = await j(`${process.env.RESULTS_API_URL}/results`).catch(() => ({ published: false }));
    if (live.published) nos = ((await j(`${process.env.RESULTS_URL}/admin/publications/${live.revision}/merit?limit=40`)) as any[]).map((r) => r.applicationNo).filter((n) => n <= 900_000);
    if (nos.length < 5) nos.push(...Array.from({ length: 10 }, (_, i) => 1 + i * 7919));
    const people = (await j(`${process.env.APPLICATIONS_URL}/applications/lookup-by-no`, { nos })) as any[];
    console.log('Demo candidate logins (web UI: http://localhost:8000):');
    for (const p of people.slice(0, 8)) {
      const card = await j(`${process.env.ADMITCARDS_URL}/admit-cards/candidates/${p.id}`);
      const res = live.published ? await j(`${process.env.RESULTS_API_URL}/results/${p.applicationNo}?dob=${p.dob}`) : null;
      console.log(`  roll ${String(p.applicationNo).padEnd(7)} dob ${p.dob}   card: ${card.status ?? 'not released'}   result: ${res?.rank ? `rank ${res.rank}` : 'none'}`);
    }
    return;
  }
  if (cmd === 'invariants') {
    process.exit((await checkInvariants()) ? 0 : 1);
  }
  const wanted = cmd === 'property' ? '90' : process.argv[3];
  const chosen = cmd === 'all' ? SCENARIOS : SCENARIOS.filter((s) => String(s.n) === wanted);
  if (chosen.length === 0) {
    console.error(`unknown scenario "${process.argv[3]}". Try: runner list`);
    process.exit(2);
  }
  const results = chosen.map((s) => ({ s, ok: runScenario(s, seed) }));
  const inv = await checkInvariants();
  console.log('\nSummary:');
  for (const { s, ok } of results) console.log(`  ${ok ? 'PASS' : 'FAIL'}  scenario ${s.n}: ${s.title}`);
  console.log(`  ${inv ? 'PASS' : 'FAIL'}  all invariants`);
  console.log(`  seed ${seed} (repeat with --seed ${seed})`);
  process.exit(results.every((r) => r.ok) && inv ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
