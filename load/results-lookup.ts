// Scaled-down load test of RESULT LOOKUPS (result day: about 20 lakh lookups in
// the first hour, about 555/s on average).
//
//   docker compose --profile tools up -d lb
//   docker compose up -d --scale results-api=4
//   docker compose run --rm loadtest
//
// It samples real (roll number, date of birth) pairs from the live revision,
// then runs autocannon in stages of increasing concurrency against the local
// balancer (Caddy -> every results-api replica). 10% of requests use a wrong
// date of birth (they must get 404, never another candidate's result).
import autocannon from 'autocannon';
import { mkdirSync, writeFileSync } from 'node:fs';

const TARGET = process.env.TARGET ?? 'http://lb:8080';
const RESULTS = process.env.RESULTS_URL!;
const APPS = process.env.APPLICATIONS_URL!;
const STAGES = (process.env.STAGES ?? '10,50,100,200').split(',').map(Number);
const SECONDS = Number(process.env.SECONDS ?? 15);

async function json(url: string, body?: unknown) {
  const r = await fetch(url, body === undefined ? undefined : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return r.json() as Promise<any>;
}

const live = await json(`${TARGET}/results`);
if (!live.published) {
  console.error('No result revision is live yet. Publish one first (scenario 12 does): docker compose run --rm runner scenario 12');
  process.exit(1);
}
const nos: number[] = (await json(`${RESULTS}/admin/publications/${live.revision}/sample?n=5000`)).filter((n: number) => n <= 900_000);
const pairs: { no: number; dob: string }[] = (await json(`${APPS}/applications/lookup-by-no`, { nos })).map((r: any) => ({ no: r.applicationNo, dob: r.dob }));
console.log(`revision ${live.revision} (${live.total} results); ${pairs.length} real candidates sampled; target ${TARGET}`);

let i = 0;
const rows: Record<string, unknown>[] = [];
for (const connections of STAGES) {
  const res = await autocannon({
    url: TARGET,
    connections,
    duration: SECONDS,
    requests: [
      {
        setupRequest: (req) => {
          const p = pairs[i++ % pairs.length]!;
          const dob = i % 10 === 0 ? '1900-01-01' : p.dob; // 10% wrong DOB -> 404
          return { ...req, method: 'GET', path: `/results/${p.no}?dob=${dob}` };
        },
      },
    ],
  });
  const row = {
    connections,
    reqPerSec: Math.round(res.requests.average),
    p50ms: res.latency.p50,
    p99ms: res.latency.p99,
    maxMs: res.latency.max,
    total: res.requests.total,
    ok2xx: res['2xx'],
    notFound: res.non2xx,
    errors: res.errors,
    timeouts: res.timeouts,
  };
  rows.push(row);
  console.log(JSON.stringify(row));
}

console.table(rows);
mkdirSync('load/results', { recursive: true });
const file = `load/results/lookup-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
writeFileSync(file, JSON.stringify({ target: TARGET, revision: live.revision, seconds: SECONDS, stages: rows }, null, 2));
console.log(`saved ${file}`);
