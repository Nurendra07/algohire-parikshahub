# STATUS: sticky note

_Last updated: Sun 6 Dec 2026_

## Where we are
- ✅ **New applicant gets a seat and a card from the UI (6 Dec).** Controller: **Publish a new allocation (seats new applicants)** (a published re-run; candidates already seated keep their seats unless the rules move them, and a moved seat's card is reissued on the next release) and **Release this candidate's card** by roll number (gateway `POST /api/gw/ctl/card-runs {rollNo}`: checks the seat, then a one-card release starting exactly at that applicant). Tested locally: roll 900004 applied and paid; release refused before the allocation ("no seat yet"); after it, seat D04 Centre 10 and card ready; all 7 invariant checks PASS.
- ✅ **Apply from the web page (6 Dec).** Landing page → **Apply as a new candidate**: name, date of birth, phone, category, three districts → **Submit and pay ₹500**. The gateway (`POST /api/gw/public/apply`, 3 per minute per IP) submits the application and pays the fee under one trace id (`apply-…`), retrying the payment while payments has not yet received `applications.submitted`, and logs the new candidate in; their page shows the trace id. Replaces the curl commands in the video prep. Tested locally: roll 900002 applied and paid in 2 s, trace shows application → submitted → payment → succeeded → confirmed.
- ✅ **Full suite (6 Dec, local 9-lakh stack): 50/52 pass in 584 s.** Scenario 11 failed its precondition (shift 2 had 1,150 sheets, it needs more than 3,000), and scenario 13 reached 900 of 2,248 (the rest are test roll numbers with no applicant, so no phone). Both fixed and re-run green: scenario 11 now uploads its own sheets; notifications now count ranked roll numbers with no phone as unreached (was: skipped silently) and complete once every contactable person is reached. Details in solution §6. New: scenarios 6 and 8 tests pass; architecture now has system, reliability and deployment diagrams; every doc matches the code.
- ✅ **UI redesign (6 Dec, local; not yet live).** A public landing page explains the exam in plain words: nine steps drawn as OMR bubbles that fill with ink as the live exam reaches them, live counts (new public, cached `GET /api/gw/public/summary`), one-click demo candidates and a sentence per staff role. The candidate page opens with their own bubble row (applied → fee → seat → card → exam → scanned → marked → result). One design system for every role (`web/src/styles.css`: ballpoint ink for done, OMR red for to-do, serif headings), mobile layout tested. The video script (`docs/ui-demo-guide.md` §3) is rewritten for the live URL.
- ✅ **LIVE: https://parikshahub.vaskuriindustries.com** (6 Dec). 1 lakh applicants seated in 17 s; 3,000 with sheets, cards and result revision 1; all 7 invariant checks PASS on the server. Verified: every staff login (and the public `-demo` passwords are refused), a candidate login (seat, card PDF, QR VALID, rank, marks history), a candidate gets 403 on the controller API, raw APIs 401 without the operator login, HTTP redirects to HTTPS, Homler unaffected.
  - **Bug found on first deploy, fixed:** `bootstrap` did not receive the `DB_PW_*` passwords, so it created the DB roles with the local defaults and every service was refused in production. `compose.yml` now passes them.
- ✅ **`ph` operator helper** (`deploy/ph.sh`): `candidates`, `cards [release]`, `results`, `notify <revision>`, `campaigns`, `departments`, `invariants`, `status`, `logs`. It reaches the services inside Docker (no open ports, no passwords). Tested locally: `ph cards 88845255` listed card holders and passed the checks; `ph notify 3` sent to 500 candidates at ≤ 100 SMS/s.
- ✅ **Controller: Normalisation card.** It shows the latest version, how many candidates it holds, whether it can be published (and why not), and a **Recompute normalisation** button (gateway `POST /api/gw/ctl/normalise` → scoring `/admin/normalise`). Before this, sheets uploaded or reviewed after the final keys needed a curl call to reach a result. Tested locally: v6 (0 candidates, 500 sheets missing) → button → v7 (500 candidates), ready to publish.
- ✅ **Deploy profile (1 lakh) ready, not yet on the VPS.**
  - **Isolated:** `/opt/parikshahub`, Docker project `parikshahub`, one entry on `127.0.0.1:7200` (host nginx → it), every container in `parikshahub.slice` (2.5 CPU / 7 GB cap).
  - **Locked down:** raw `/api/<service>/*` behind the operator login (Caddy basic auth); only the UI, `/api/gw/*` and result lookups are public; gateway rate limits (20 req/s per IP, 10 logins/min); live staff passwords differ from the `-demo` ones.
  - **Live content:** `demo-seed` with `DEMO_SHEETS=3000` gives the first 3,000 seated candidates sheets, admit cards, final keys and a published result.
  - **Release all** button for the controller.
  - **Scripts:** `deploy/teardown.sh` (remove everything), `deploy/reset-demo.sh` (wipe data, re-seed), `deploy/nginx-parikshahub.conf`, `deploy/README.md`.
  - **Demo:** show `deploy/README.md`; `curl https://<domain>/api/applications/admin/stats` → 401 without the operator login.
- ✅ Step 1: scaffold (messaging backbone)
- ✅ **Step 2a: scenario 1 (payments).**
- ✅ **Step 2b: scenario 2 (allocation) at 9 lakh.** Live run about 90 s, identical on re-run. **17/17 tests pass.**
- ✅ **Step 3a: scenario 4 (admit cards, worker killed mid-run).** 2,000/2,000 cards, no gaps, no duplicates. About 217 cards/s with 3 workers.
- ✅ **Step 3b: scenario 7 (resumable, de-duplicated uploads).** 4/4 tests pass; ingest about 1,000 sheets/s.
- ✅ **Step 4: scenario 10 (revised key → re-score → re-normalise → explained).** Passes in 40 s; 21,734 sheets re-normalised.
- 🎯 **All 5 Minimum scenarios (1, 2, 4, 7, 10) work and are tested.**
- ✅ **Step 5: scenario runner + documents.** `runner list | scenario <n> --seed | all | invariants`; README, solution.md, events.md, openapi.yaml, operations.md; one-command demo data (`demo-seed`).
- ✅ **Strong items:**
  - scenario 11 (scoring crash);
  - property tests (invariants 2–4, mutation-checked);
  - **scenario 12** (results read model, publication minute, readiness gate);
  - **load test** (about 4,060/s per replica, about 10,400/s with 4);
  - **scenario 9** (12,000 objections, upheld refunded once);
  - **scenario 13** (SMS 100/s, 2% silent loss → WhatsApp, 0 duplicates);
  - **scenario 5** (photo reissue jumps the bulk run);
  - **scenario 3** (centre cancelled: only its 900 move, cards reissued, notified once).
- 🎯 **Every scenario on the Strong list now passes:** 1, 2, 3, 4, 5, 7, 9, 10, 11, 12, 13, plus property tests and the load test.
- **Bugs found and fixed while building them:**
  - a Postgres 65,535-parameter limit hit in the results build;
  - a race where a job could be queued before its transaction committed (admit cards, notifications);
  - an array passed into a raw SQL template;
  - stuck runs with no sweeper (added for allocation and results);
  - `docker compose run` silently resetting scaled replicas during the load test.
- ✅ Business rules written in [`docs/business-logic.md`](business-logic.md)
- ✅ **Committed and pushed** (9 commits; repo is public).
- ✅ **Outstanding level:**
  - **16** (corrupt-sheet + dead-letter alerts);
  - **15** (late, out-of-order attendance; absent and wrong-shift sheets flagged);
  - **17** (v1 and v2 producers and consumers side by side);
  - **18** (merit list rebuilt from history, hash-identical);
  - **14** (corrected revision; signed department notices; one down for a day);
  - **tracing** (one id across HTTP, events and jobs; trace re-joins after the async payment callback).
- **Full suite after the Outstanding work:** 43/50 passed on the first run. The 7 failures were 3 test bugs and 2 real bugs (the live revision was picked by publication time; the results-api cache froze after the platform clock moved back). Both are fixed, and every failed test re-passed (scenarios 1, 11, 12, 14 and 18 rerun). The full suite has **not** been rerun end to end since.
- ✅ **Release all** (controller → admit cards): the real release for every seated candidate, with a confirmation showing the count and an estimated time. "Release N" stays as the demo-sized release.
- ✅ **Web UI + gateway:** a login per role (candidate, controller, reviewer, hub, department), tested in the browser. Role checks enforced (403 across roles).

## Doing now
- Next: deploy to the VPS once SSH works and DNS shows the VPS IP. Then: a fresh-clone check (`docker compose down -v` → `up`), the video script, and Strong items (scenario 11 test, property test, results read model).

## Needed from you
1. **Commit and push permission.** May I commit after every tested step and push to `github.com/Nurendra07/algohire-parikshahub`? Is that repo public yet? It must be public by submission.
2. **VPS access, by SSH key; never send a password in chat.**
   - the VPS IP address and its OS (Ubuntu 22.04/24.04?);
   - its plan size (RAM/disk), from the Hostinger panel;
   - add this machine's public SSH key in Hostinger → VPS → SSH keys (I'll show you the key), so I can run `ssh root@<ip>`.
3. **URL choice:** a subdomain of your domain (then add an A record → VPS IP in Hostinger DNS), or `<ip>.sslip.io` (no setup).
4. **Later, only you can do these:**
   - record the ≤3-minute video (I'll write the script and the commands to run);
   - upload your resume to the form;
   - submit the form once, about 22:00 IST Sunday. I'll draft the written answers.

## Next
1. **Step 2b (Sat evening):** allocation service + worker → scenario 2 at full scale (9 lakh rows), and the seed generator. Then deploy a skeleton to the VPS.
2. **Sun AM:**
   - admit cards + worker → scenario 4;
   - scanning + hub simulator + ingest worker → scenario 7;
   - scoring + worker → scenario 10.
3. **Sun PM:**
   - scenario runner;
   - docs (solution, openapi, events, operations);
   - gateway + web with role logins;
   - final deploy, video, submit.
- **Stretch:** scenarios 5, 11, 16 and 12, plus property tests.
- Remove `services/hello` (its tests move to payments).

## Decision log
- **D-storage: SeaweedFS instead of MinIO.** MinIO images can no longer be pulled. SeaweedFS is S3-compatible and we use the standard S3 SDK.
- **D-db-grants:** service roles get CREATE on the database (the drizzle migrator needs it). They still have no USAGE on other schemas, and a test proves it.
- **D-scale:** the demo holds the full 9 lakh applicants. File-heavy runs (PDFs, images) take a configurable size. Throughput is measured and projected in `operations.md`.
- **D-questions:** no clarifying email sent. Our assumptions A1–A6 are recorded in `business-logic.md`.
- **D-pay-1: a callback is a hint; the status query is the truth.**
- **D-pay-2: at most one open attempt per charge.** A partial unique index enforces it, and a retry resolves the old attempt first.
- **D-pay-3: late audit.** Failed attempts are re-checked for 48 hours. This catches money captured after the gateway said "failed", even when the callback was also lost.

## Build log (what was built / why / how to demo)

### Step 1: scaffold (messaging backbone)
| File | What it does | How to explain it |
|---|---|---|
| `packages/shared/src/envelope.ts` | Standard event envelope: id, type, version, traceId, causationId, aggregateId | "Every event looks the same, so dedupe, tracing and versioning are solved once." |
| `packages/shared/src/events.ts` + `catalog.ts` | Event catalogue with versions + upcasters | "Old messages are upgraded; newer ones are accepted if the change is additive." (scenario 17) |
| `packages/shared/src/outbox.ts` | `addToOutbox` inside the business transaction; the relay uses `SKIP LOCKED` → `XADD` → mark published | "State and event commit together. A crash only causes a re-publish, which the inbox absorbs." |
| `packages/shared/src/consumer.ts` | Redis Streams consumer groups: inbox dedupe, re-claim of stuck messages, DLQ after 5 tries | "At-least-once delivery plus an idempotent handler gives an effectively-once result." |
| `packages/shared/src/queue.ts` | BullMQ: retries, priorities, `<queue>-dlq`, traceId in job data | |
| `packages/shared/src/clock.ts` | Platform clock = real time + an offset shared via Redis | "Tests can jump to the publication minute." |
| `packages/shared/src/service.ts` | `runService()`: migrate → clock → relay → consumer → routes → graceful shutdown | Every service file holds only its business logic. |
| `scripts/bootstrap.ts` | A role and schema per service, plus the S3 buckets | "Isolation is enforced by Postgres grants." |

### Step 2a: scenario 1 (payments)
**Flow:**
1. `POST /applications` → `applications.submitted`.
2. Payments opens a charge (₹500 due, or waived).
3. `POST /payments` → gateway order.
4. The callback triggers a status-query check → `payments.succeeded`, exactly once.
5. Applications marks the fee paid → `applications.confirmed`, which allocation will consume.

| File | What it does |
|---|---|
| `services/applications/src/index.ts` | Applicant profile. Fee status only moves forward (`due` → `paid`/`waived`), through a conditional update. |
| `services/payments/src/schema.ts` | The DB guards: one charge per (applicant, purpose); one open attempt per charge; one refund per captured attempt. |
| `services/payments/src/logic.ts` | `startPayment` (safe to repeat), `reconcileAttempt` (status query), `applySuccess` (first success pays, any later one is refunded), `executeRefund` (idempotent), plus the reconciler and late audit. |
| `services/payments/src/gateway.ts` | Gateway client with 3s timeouts; HMAC check on callbacks. |
| `simulators/payment-gateway/src/index.ts` | Fault switches: `createDelayMs`, `duplicateCallbacks`, `holdLastCallback` (+ `/admin/release-held`), `dropCallbacks`, `statusLiesFailedMs`, `outcome`. |

**Tests** (`tests/scenario-01-payments.test.ts`):
- timeout + duplicate callback + a callback an hour late → charged once, confirmed once;
- no callbacks at all → the reconciler alone completes the payment;
- the status query lies and the candidate pays twice → the extra capture is refunded **exactly once** (the gateway ledger agrees);
- 10 simultaneous Pay clicks → 1 attempt;
- a waived applicant is confirmed without paying;
- a forged callback is rejected with 401.

**Demo it:**
```powershell
docker compose up -d --build
docker compose run --rm tests
curl.exe -s localhost:3102/admin/invariants
```

### Step 2b: scenario 2 (allocation at 9 lakh)
**Flow:**
1. `applications.confirmed` → allocation's local `candidates` table.
2. `POST /allocation/runs` → BullMQ queue `allocation` (job id = run id).
3. The **allocation worker** (its own container) runs the pure algorithm and writes the whole result in ONE transaction.
4. → `allocation.published`. Admit cards will page through `GET /allocation/runs/:id/assignments`, getting the result by reference instead of 9 lakh messages.

| File | What it does | How to explain it |
|---|---|---|
| `services/allocation/src/algorithm.ts` | Pure function: accessibility first (ground floor; scribe = 2 seats in the same centre and shift), then preference order by application time; overflow goes to other districts with rank 0. | "No DB, no clock, no randomness, so the same input gives the same output, proven by hash." |
| `services/allocation/src/schema.ts` | Seats are pre-materialised rows. PK(run, seat) and UNIQUE(run, candidate, role). | "Overfilling is impossible at the database level." |
| `services/allocation/src/run.ts` | Executes a run in one transaction; a completed run is skipped. | "Kill the worker mid-run: the transaction rolls back and BullMQ retries." |
| `workers/allocation/src/index.ts` | BullMQ worker, concurrency 1, lock 60s. | Scales with `--scale worker-allocation=N`. |
| `services/allocation/src/centres.ts` | 30 districts × 15 centres, 200–1,200 seats/shift, 25% ground floor, ≥6% spare capacity. | |
| `services/applications/src/seed.ts` | Deterministic 9 lakh applicants from a seed. | "Seeded applicants count as paid via an offline import." |
| `packages/shared/src/consumer.ts` | **Batched handling:** one transaction per batch, falling back to one-by-one on any error. | Raised consumption from 110 to about 1,000 events/s. |

**Measured locally** (Docker Desktop, 16 CPU / 8 GB):
| Step | Time |
|---|---|
| Seed 450 centres, 9.54 lakh seats | 35 s |
| Seed 9 lakh applicants (applications DB + outbox) | 193 s (about 4,660/s) |
| All 9 lakh `applications.confirmed` reaching allocation | about 16 min (110/s before batching, about 1,000/s after) |
| Allocation algorithm, in memory, 9 lakh (unit test) | 15 s; 1,900 candidates (0.2%) seated outside their 3 districts |
| **Live allocation run, 9 lakh, through the worker** | load + compute about 11 s, write 9 lakh assignments in one transaction: **about 90 s total** |
| Re-run on the same data | identical `resultHash` ✅ |
| Full test suite (17 tests) | 258 s |

**Tests:**
- `services/allocation/src/algorithm.test.ts`:
  - 9 lakh candidates: no overfill, every accessibility need met, scribes seated together;
  - an identical hash when the input is shuffled;
  - fairness: an earlier applicant is never refused their first choice while a later one gets it;
  - an over-capacity case is reported instead of overfilled.
- `tests/scenario-02-allocation.test.ts`: a live run through the worker, the invariants checked through `/admin/invariants`, then a re-run with the same hash.

**Demo it:**
```powershell
curl.exe -s -X POST localhost:3103/allocation/runs -H "content-type: application/json" -d '{\"publish\":true}'
curl.exe -s localhost:3103/admin/invariants
```

### Step 3a: scenario 4 (admit cards, worker killed mid-run)
**Flow:**
1. `allocation.published` → admit cards remember the current run.
2. `POST /admin/card-runs` (the board releases cards) → a **plan** job.
3. The worker pages through the allocation API and the applications lookup, and writes one `cards` row per candidate with a deterministic chunk number.
4. One **chunk** job per 250 cards → render PDF → store at `cards/<application>/v<version>.pdf` → mark ready.
5. When no card is still queued → `admitcards.run_completed`, exactly once.

| File | What it does | How to explain it |
|---|---|---|
| `services/admitcards/src/schema.ts` | UNIQUE(application, version), plus **one valid card per candidate** (a partial unique index). | "A duplicate card row can't exist; a replaced card must be invalid." |
| `services/admitcards/src/generate.ts` | plan / chunk / completion check; PDF + QR rendering; the one-shot crash fault. | "Killed mid-chunk: the job isn't acked, the lock expires, BullMQ re-dispatches it, ready cards are skipped, and the same S3 key is overwritten. So no gaps and no duplicates." |
| `services/admitcards/src/index.ts` | Release endpoint, "where is my card" (with how many are ahead of you), PDF download, **public QR check** (`/verify/:cardId`, masked name), invariants, and a sweeper that re-queues stuck chunks every 30 s. | |
| `workers/admitcards/src/index.ts` | CPU-bound worker, concurrency 2, lock 20 s, up to 5 stalls allowed. | Scales with `--scale worker-admitcards=N`. |

**Measured locally:**
| Workers | 3,000 cards | Rate | All 9 lakh |
|---|---|---|---|
| 1 (concurrency 2) | 35.2 s | about 85/s | about 2.9 h |
| 3 (concurrency 2 each) | 13.8 s | about 217/s | **about 69 min** |
| 2,000 cards with a worker crash + restart | 34.8 s | | |

**Test:** `tests/scenario-04-admitcards.test.ts`. The worker exits (code 137) after 300 cards, mid-chunk. Checked: the run completes, 0 still queued, no candidate has two valid cards, every PDF is in storage, the QR check is VALID, and the PDF downloads.

**Demo it live (the video):**
```powershell
docker compose up -d --scale worker-admitcards=3
curl.exe -s -X POST localhost:3104/admin/card-runs -H "content-type: application/json" -d '{\"limit\":20000}'
docker compose kill worker-admitcards    # mid-run
docker compose up -d --scale worker-admitcards=3
curl.exe -s "localhost:3104/admin/invariants?cardRunId=<id>"
```

### Step 3b: scenario 7 (resumable, de-duplicated sheet uploads)
**Protocol:**
1. `POST /uploads` declares the manifest (barcode, length and fingerprint per sheet), the total size and the batch fingerprint.
   - An identical batch already ingested gets `duplicate_batch`, and no bytes are sent.
2. `PUT /uploads/:id?offset=N` sends one chunk with `x-chunk-sha256`. A torn chunk fails the fingerprint and gets a 400; a wrong offset gets a 409 with the offset to resume from; a replayed chunk is a no-op.
3. `GET /uploads/:id` returns how many bytes arrived, so the hub resumes from there.
4. On the last byte, an `ingest` job is queued (job id = upload id). A 30 s sweeper re-queues anything stuck.

**Ingest worker:**
1. Reassemble the chunks and check the batch fingerprint.
2. Cut the batch into sheets by the manifest.
3. Store each image at `sheets/<barcode>/<sha256>`.
4. INSERT each sheet ONCE (the barcode is the primary key). Only rows inserted now emit `scanning.sheet_received`.

Same barcode with the same content is a duplicate; with different content it is a **conflict**, kept aside and never overwritten.

| File | What it does |
|---|---|
| `packages/shared/src/sheet.ts` | The sheet file format, a stand-in for OMR output. `?` = unreadable (review), garbage = corrupt. |
| `services/scanning/src/index.ts` | The upload protocol, sheet lookup, and the invariant 4 check (no sheet lost, each announced exactly once). |
| `services/scanning/src/ingest.ts` | Idempotent ingest; images stored 25 at a time. |
| `workers/ingest/src/index.ts` | BullMQ worker; scales with `--scale worker-ingest=N`. |
| `simulators/scan-hub/src/index.ts` | Deterministic batches from a seed; switches for `breakAfterBytes` (+ a torn chunk), `resumeUploadId`, `unreadableRate`, `corruptCount`. |

**Measured:** 10,000 sheets uploaded in 1.5 s; upload + ingest in 9.8 s (**about 1,000 sheets/s per worker**). A night's 2 lakh sheets take about 3.5 min.

**Bug found and fixed:** a 10,000-sheet manifest (about 1.3 MB) exceeded the 1 MB JSON limit. Services can now set `jsonLimit` (scanning: 8 MB), and the simulator stops with a clear error.

**Tests** (`tests/scenario-07-scanning.test.ts`):
- break → torn chunk rejected → resume from the server's offset → 300/300 new;
- the same batch from another hub → `duplicate_batch`;
- two hubs at the same moment → 250 new in total, the rest duplicates;
- unreadable and corrupt sheets are recorded and flagged;
- invariant 4 holds.

### Step 4: scenario 10 (revised key → re-score → re-normalise → explained)
**The saga:**
1. `POST /keys/3/revisions` writes the new key version, the run and its chunk list (1,000 sheets each) in **one transaction**.
2. The **scoring worker** scores each chunk (`INSERT … ON CONFLICT DO NOTHING` on PK(sheet, key version)).
3. The last chunk moves the run to `normalising`, and a **normalise** job computes the stats for every shift and writes a new normalisation version + every sheet's marks in **one transaction**.
4. → `scoring.marks_revised`.

**When a step fails:**
- A chunk is retried. Rows already scored are skipped by the primary key.
- Normalise throws `NotReady` (no key for a shift, sheets in the review queue, unscored sheets). It is retried with back-off, the reason is saved on the run (`lastError`), and a 30 s sweeper re-queues the work.
- Nothing is half-published.

| File | What it does | How to explain it |
|---|---|---|
| `services/scoring/src/scoring.ts` | Pure rules: +1/−0.25/0, dropped = +1 for everyone, several correct answers, the brief's formula, `explainChange`. | "Exact arithmetic: quarter-points and hundredths as integers. The brief's example (70 → 77.00) is a unit test." |
| `services/scoring/src/schema.ts` | Versioned `answer_keys`; `scores` PK(sheet, key version); `rescore_runs` / `rescore_chunks`; `normalisations`; `marks` (sheet, key version, norm version). | "A sheet is never scored twice against one key; every mark is traceable." |
| `services/scoring/src/jobs.ts` | publish + plan, chunk scoring, normalise (with a top-up for sheets that arrived mid-plan), crash fault. | "The scenario 8 rule lives here: a shift waits for its review queue." |
| `services/scoring/src/index.ts` | Keys and revisions, the review queue (`GET/POST /review`), `GET /candidates/:no/marks` (history + per-question reasons + normalisation stats), paged `/marks`, invariants. | |
| `workers/scoring/src/index.ts` | Chunk and normalise jobs; records why a run is waiting. | Scales with `--scale worker-scoring=N`. |

**Bugs found by the full suite, and fixed:**
1. **Allocation invariants timed out (over 5 min) right after a 9-lakh run.** The bulk insert left Postgres statistics stale, so the planner chose bad plans until autovacuum ran. Fix: `ANALYZE` the assignment tables as soon as a run commits (`services/allocation/src/run.ts`). Measured afterwards: each invariant query takes under 1 s.
2. **The scenario 10 test was not repeatable.** Its second run "revised" questions that the first run had already changed. Fix: the test now picks its 3 changes and 1 drop relative to the current key.

**Full suite:** 30/32 passed on the first run. The 2 above failed, were fixed, and passed on rerun (`tests/scenario-02…` and `tests/scenario-10…`).

**Tests:**
- `services/scoring/src/scoring.test.ts` (9 tests): marking rules, dropped questions, several correct answers, the brief's worked example, rounding, SD = 0, explanation deltas add up.
- `tests/scenario-10-revised-key.test.ts`:
  1. upload 400 sheets, add provisional keys, resolve the review queue, take a baseline normalisation;
  2. revise: 3 answers change, Q99 dropped;
  3. the run completes;
  4. invariant 5 holds, nothing is scored twice, every sheet is in the new normalisation;
  5. the candidate sees exactly which of Q5/Q17/Q42/Q99 changed, and the deltas add up to the raw change.

### Step 5: scenario runner and documents
| File | What it does |
|---|---|
| `scenario-runner/src/cli.ts` | `runner list` / `scenario <n> --seed S` / `all` / `invariants`. It runs the scenario's test file with `SCENARIO_SEED`, then calls every service's `/admin/invariants` and prints PASS/FAIL. Exits non-zero on any failure. |
| `tests/helpers.ts` | `SEED` / `rng(salt)`: every random input of every scenario comes from the seed. |
| `scripts/demo-seed.ts` | One-shot `demo-seed` container: centres → 9 lakh applicants → wait for allocation → publish allocation → provisional keys. Idempotent. `DEMO_APPLICANTS` sets the size. |
| `README.md` | One-command setup, tests, runner, scaling, live demo of a worker kill, tracing, document index. |
| `docs/solution.md` | Build order, derived requirements, conflicts and decisions, architecture diagram (mermaid), boundaries, 13 decision records, a status table for all 18 scenarios, limitations, AI use. |
| `docs/events.md` | Envelope, delivery guarantees, event catalogue (producers and consumers), queues with retry and idempotency rules, the department-verification design. |
| `docs/openapi.yaml` | All 55 routes (services + simulators) with request and response shapes. **Not machine-validated** (no YAML linter was allowed or installed). |
| `docs/operations.md` | Deployment, measured numbers (cards, scanning, allocation, scoring), result-day plan (not built), what breaks first, draining, correctness, alerts, cost. |

**Full suite on the latest code:** 31/32. Scenario 10 failed because its new seed-based roll numbers overlapped 20,000 sheets from the throughput runs (850,000–869,999), so 400 candidates had sheets in two shifts. Fixed by moving scenario 10 to 870,000–895,400, then verified: `runner scenario 10 --seed 777001` → PASS + all invariants PASS. The gap it exposed (two shifts for one roll number isn't flagged) is logged in solution.md §8.

**Runner verified:** `runner scenario 7 --seed 424242` → 4/4 steps pass, then all 5 services' invariant checks PASS.
**Demo seed verified:** on the existing stack it skips every step. ⚠️ A fresh, empty stack is **not yet** tested.

### Deploy files (ready, not used yet)
- `compose.prod.yml`: only Caddy publishes ports 80/443; all passwords come from `.env.prod` on the server.
- `deploy/Caddyfile`: automatic HTTPS for `$DOMAIN`, `/api/<service>/*` routing, and basic auth on every `/admin` endpoint.
Fault switches: `POST localhost:4001/admin/faults {"createDelayMs":4000,"duplicateCallbacks":1,"holdLastCallback":true}`. Then `POST localhost:4001/admin/release-held` delivers the late callback.
