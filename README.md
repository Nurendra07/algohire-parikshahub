# ParikshaHub

An event-driven exam platform for a fictional recruitment board: 9 lakh applicants, 450 centres, 3 shifts, scanned answer sheets and revised answer keys. It takes a candidate from **application and fee → seat allocation → admit card → sheet scanning → scoring → revised key and re-normalisation → result published at the minute → SMS/WhatsApp notification**, and tells recruiting departments, with signed notices, when their selection changes. It is built to keep its invariants when parts fail, retry, restart or receive duplicate messages.

- **Live:** https://parikshahub.vaskuriindustries.com (1 lakh applicants; 3,000 of them have sheets, admit cards and a published result. Staff logins are in the submission form; candidate logins below.)
- **Walkthrough video (≤ 3 min):** https://drive.google.com/drive/folders/1KMq-5RK0n4XWqdF73o-NPnpu4rzDFf7P

**Stack:**
- Node.js 22, Express 5, TypeScript;
- PostgreSQL 17 with Drizzle migrations (a schema and a login role per service);
- Redis 7, with Streams for events and BullMQ for jobs;
- SeaweedFS (S3-compatible) for PDFs and sheet images;
- Docker Compose;
- vitest.

## Run it (only Docker needed)

```bash
git clone https://github.com/Nurendra07/algohire-parikshahub.git
cd algohire-parikshahub
docker compose up -d --build
```

That starts everything:
- Postgres, Redis and object storage;
- 9 services (applications, payments, allocation, admitcards, scanning, scoring, results, notifications, and the `hello` scaffold), plus `results-api` for lookups and the `gateway` that serves the web UI;
- 6 kinds of worker: `worker-allocation`, `worker-admitcards`, `worker-ingest`, `worker-ingest-legacy` (still emits event v1, for scenario 17), `worker-scoring`, `worker-notify`;
- 4 simulators: payment gateway, scanning hub, SMS/WhatsApp vendor, department servers;
- a one-shot `demo-seed` that creates demo data.

**Demo data:**
- 450 centres;
- **9 lakh applicants**;
- an allocation, published once allocation has received every applicant;
- provisional answer keys.

The 9-lakh seed takes about 3 min to insert, and about 16 min until allocation has every applicant; the allocation itself then takes about 90 s. To use less, start with `DEMO_APPLICANTS=20000 docker compose up -d --build`. Follow progress with `docker compose logs -f demo-seed`.

**Stop:** `docker compose down`. **Wipe everything:** `docker compose down -v`.

| Service | Local URL | Owns |
|---|---|---|
| applications | http://localhost:3101 | applicant profile, fee status |
| payments | http://localhost:3102 | charges, attempts, refunds |
| allocation | http://localhost:3103 | centres, seats, allocation runs |
| admitcards | http://localhost:3104 | card versions, PDFs, QR verification |
| scanning | http://localhost:3105 | resumable uploads, sheets |
| scoring | http://localhost:3106 | answer keys, scores, review queue, normalisation, marks |
| results (builder) | http://localhost:3107 | result revisions, publication minute, read model |
| results-api (lookups) | http://localhost:3108+ | `GET /results/:rollNo?dob=` from Redis only |
| notifications | http://localhost:3120 | campaigns, delivery ledger, receipts, fallback |
| **gateway + web UI** | **http://localhost:8000** | role logins; serves the React app |
| sim: SMS/WhatsApp vendor | http://localhost:4003 | 100/s limit, 2% silent drops, late receipts |
| sim: payment gateway | http://localhost:4001 | fault switches: `/admin/faults` |
| sim: scanning hub | http://localhost:4002 | `POST /admin/upload` |
| sim: department servers | http://localhost:4004 | verify signed notices; `/admin/down`, `/admin/up`, `/admin/received` |

In production everything sits behind Caddy at `https://<domain>/api/<service>/…`. Only the web UI, `/api/gw/*` and the result lookups `/api/results/*` are public; every other `/api/*` path needs the operator login.

## Tests

```bash
docker compose run --rm tests
```

This runs every unit and integration test against the running stack: 52 tests across 25 files, about 10 minutes on the 9-lakh stack. Last full run (6 Dec): 50 of 52 passed; the two failures were fixed and re-run green ([docs/solution.md §6](docs/solution.md)). It covers:
- the marking rules (including the brief's worked example);
- event versioning;
- the 9-lakh allocation property checks;
- each scenario with its failures injected.

## Scenario runner

One command runs a scenario end to end against the running system, with its faults injected, and then checks **every invariant across all services**. Every random input comes from the seed, so a run can be repeated.

```bash
docker compose run --rm runner list                       # the scenarios and their faults
docker compose run --rm runner scenario 4 --seed 42       # one scenario
docker compose run --rm runner all --seed 42              # every implemented scenario
docker compose run --rm runner invariants                 # just the invariant checks
```

On a stack that already ran a seed, use a new seed, or `docker compose down -v` first, for an exact repeat.

| # | Scenario | Faults injected |
|---|---|---|
| 1 | Pay; gateway times out; duplicate + hour-late callbacks | gateway delay, duplicate/held/dropped callbacks, lying status query |
| 2 | Allocation for 9 lakh; identical re-run | re-run on the same data |
| 4 | Admit cards; a worker killed mid-run | worker exits (code 137) mid-chunk |
| 7 | Upload breaks and resumes; same batch twice | connection drop + torn chunk, duplicate and concurrent uploads |
| 10 | Revised key → re-score → re-normalise → explain | review queue blocks normalisation until resolved |

All scenarios in the runner: 1, 2, 3, 4, 5, 7, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, plus `runner property` (random action sequences) and `91` (tracing). `runner list` shows each one's faults.

The status of all 18 scenarios is in [docs/solution.md §6](docs/solution.md#6-scenarios-what-passes).

### Kill a worker yourself (live demo)

```bash
docker compose up -d --scale worker-admitcards=3
curl -X POST localhost:3104/admin/card-runs -H 'content-type: application/json' -d '{"limit":20000}'
docker compose kill worker-admitcards        # mid-run
docker compose up -d --scale worker-admitcards=3
curl "localhost:3104/admin/invariants"       # no gaps, no duplicates
```

## Scale a worker

```bash
docker compose up -d --scale worker-admitcards=3   # or worker-allocation, worker-ingest, worker-scoring, worker-notify
```

Each worker kind is its own container type. You can scale, stop, kill or restart any single component while the rest carry on.

## Load test (result lookups)

```bash
docker compose run --rm runner scenario 12        # publishes a result revision (if none is live)
RESULTS_API_REPLICAS=4 docker compose up -d        # optional: more lookup replicas
docker compose --profile tools up -d lb            # local balancer over every results-api replica
docker compose run --rm --no-deps loadtest         # stages 10/50/100/200 connections, 15 s each
```

It uses real roll number + date of birth pairs, 10% of them deliberately wrong, and saves the numbers to `load/results/`. **Measured:**
- about **4,060 lookups/s** per replica;
- about **10,400/s with 4 replicas**, p99 0.3 s, 0 errors;
- the result-day average is about 555/s.

Details and where it starts to struggle: [docs/operations.md §5](docs/operations.md#5-result-day).

## Web UI and demo logins

Open **http://localhost:8000** locally, or the live URL. The UI is deliberately plain (the brief judges the core); every screen is driven by the same APIs the tests use.

| Role | Login | What to try |
|---|---|---|
| **Candidate** | Roll number + date of birth. Print real ones with `docker compose run --rm runner candidates` | Application and fee, exam centre, admit card (status → PDF, QR check), result (rank, revision), marks history with **why they changed** (per question), file an objection (₹100, paid through the gateway) |
| **Controller** | `controller` / `controller-demo` | Live invariant dashboard (all services); finalise keys; **publish results N minutes ahead**, then **jump the platform clock** to the minute; release admit cards; **arm a worker crash**; re-run allocation (same hash); **cancel a centre** |
| **Reviewer** (examiner) | `reviewer` / `reviewer-demo` | Resolve unreadable sheets (a shift's normalisation waits for this queue); uphold or reject objections (upheld fees are refunded once) |
| **Hub** (scanning hub) | `hub` / `hub-demo` | Upload a batch with **"drop connection after N bytes"**, then **Resume**; watch ingest results (new / duplicates / review / corrupt) |
| **Department** | `department` / `department-demo` | The live merit list (rank, roll number, marks; no personal details) |

**Live candidate logins** (fake seeded people): roll `5549` / `2001-12-22` (rank 6), roll `3558` / `1991-11-27`, roll `7385` / `1995-05-17`.

These `-demo` staff passwords work **locally only**. The live URL has its own demo staff logins (demo accounts on generated data; the live data can be reset at any time):

| Role (live) | Username | Password |
|---|---|---|
| Controller | `controller` | `ctl-78ff021d97` |
| Examiner | `reviewer` | `rev-40d897ff21` |
| Scanning hub | `hub` | `hub-953ad86c34` |
| Department | `department` | `dep-d1a4cf84e5` |

The raw service APIs on the live URL stay behind a separate operator login, available on request. Candidates log in the same way locally and live (roll number + date of birth from the seeded data). Deployment on a shared VPS (isolated, capped, removable): [deploy/README.md](deploy/README.md). Roles are enforced by the gateway (`services/gateway`): a candidate only ever sees their own data, and calling another role's API gets 403.

### How each screen is organised
Every screen opens with one paragraph on **who this person is**, and every panel has a **"What you see / Why it matters"** line.

The **controller** screen follows the exam in order:
- **A · Right now:** the brief's invariants in plain words (HOLDS / BROKEN, checked live through each service's API), and the alerts that need a person.
- **B · The exam, step by step:**
  1. **Seat allocation:** the published run, its hash, a re-run to prove determinism, and cancelling a centre.
  2. **Admit cards:** releases (planning → generating → completed), and a resilience demo that kills a worker mid-run.
  3. **Answer keys:** each shift's key version, provisional → final.
  4. **Results:** numbered revisions (scheduled → live → superseded), each with its reason and how many results changed.
- **C · Tools:** the platform clock (jump to a publication minute) and tracing (one id across services, events and jobs).

### A 5-minute click-through
1. **Hub:** upload 500 sheets with "drop connection after bytes" = `20000` → *interrupted* → **Resume** → *ingested* (each sheet once; some go to review).
2. **Reviewer:** resolve the new unreadable sheets.
3. **Controller:** watch the invariants stay PASS. **Arm crash** (300) → **Release** 3,000 cards → the worker dies and restarts, and the run still completes.
4. **Controller:** *Publish results* in 10 minutes → **Jump to** that time → the new revision is live.
5. **Candidate** (`runner candidates`): see the result, the reasons marks changed, and the admit card PDF and QR check.
6. **Department:** the same revision's merit list.

## How one candidate moves through the system

Every arrow below is an event (**outbox → Redis stream → consumer inbox**) or a BullMQ job; the diagrams are in [docs/solution.md §4](docs/solution.md#4-architecture).

1. **applications** stores the application → `applications.submitted` → **payments** opens the fee charge; the gateway's signed callback triggers a status query, and `payments.succeeded` → applications marks the fee paid → `applications.confirmed` → **allocation**.
2. **allocation** queues a run (`worker-allocation`): a pure function of its input, written in one transaction → `allocation.published` → **admitcards** plans the release; `worker-admitcards` writes PDFs to S3 in stable chunks.
3. The scanning hub uploads sheets (resumable, per-chunk SHA-256) → **scanning** queues ingest (`worker-ingest`) → `scanning.sheet_received` → **scoring** scores it against the shift's current key; unreadable sheets go to the reviewer, corrupt ones raise an alert.
4. A key revision runs the re-score saga (`worker-scoring`) and a new normalisation. **results** checks the readiness gate, builds numbered revision N, writes the Redis read model for `results-api`, and schedules it for its minute.
5. In the same build transaction, each department whose selection changed gets a **signed, sequenced notice**; **notifications** sends one SMS per candidate at ≤ 100/s (`worker-notify`), with one WhatsApp fallback when no receipt arrives.

## Trace a request

Send `x-trace-id: <anything>` with a request. The same id follows it through every service, event and job, including the asynchronous payment confirmation:

```bash
docker compose run --rm runner trace <trace-id>      # the timeline (also in the controller UI: "Trace")
docker compose logs | grep <trace-id>                # every log line
```

## Documents

| Document | What's in it |
|---|---|
| [docs/solution.md](docs/solution.md) | Derived requirements, conflicts and decisions, the system / reliability / deployment diagrams, boundaries, decision records, scenario status, known limitations, use of AI |
| [docs/business-logic.md](docs/business-logic.md) | Every business rule in plain language, plus assumptions |
| [docs/events.md](docs/events.md) | Every event and queue: shapes, versions, producers, consumers, retry rules; department notices (signature, sequence, how to verify); vendor receipts |
| [docs/openapi.yaml](docs/openapi.yaml) | Every HTTP endpoint (gateway, services, results lookups, operator, simulators) |
| [docs/operations.md](docs/operations.md) | The live deployment, measured numbers, admit-card release and result-day plans, monitoring and alerts, cost |
| [deploy/README.md](deploy/README.md) | Deploying on a shared VPS: isolation, the `ph` operator commands, update, reset, teardown |

## Repository layout

```
packages/shared/   envelope, event catalogue + versioning, outbox/relay, inbox consumer, queues, clock, tracing, storage
services/<name>/   one service each: schema + migrations (drizzle/), HTTP API, event handlers
workers/<name>/    BullMQ workers (allocation, admitcards, ingest, scoring, notify)
simulators/        payment gateway, scanning hub, SMS/WhatsApp vendor, department servers (fault switches)
web/               React + Vite UI, served by services/gateway
scenario-runner/   the scenario runner CLI
scripts/           bootstrap (DB roles, buckets), demo-seed
tests/             integration tests per scenario
load/              lookup load test (autocannon)
deploy/            Caddyfile, nginx site, systemd slice, ph.sh, reset-demo.sh, teardown.sh;  compose.prod.yml is the production override
docs/              documents above
```
