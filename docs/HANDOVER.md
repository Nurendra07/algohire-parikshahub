# HANDOVER: full session context (read this first in any new session)

_Last updated: Sun 6 Dec 2026, early morning IST. HEAD on `main` = `5d2b022` (pushed, clean)._

---

## 1. Goal

- **What:** the Algohire take-home for **Software Engineer (Full Stack)**: build **ParikshaHub**, an event-driven exam platform for a fictional recruitment board.
- **Deadline:** **Sun 6 Dec 2026, 23:59 IST.**
  - Only the **last commit before the deadline** is reviewed.
  - **Never push after it.**
- **Submit** once, via the Google Form in the Algohire email. It asks for:
  - your resume (PDF);
  - the **public repo** URL;
  - the **live URL**;
  - a **video of 3 minutes or less** (Loom/Drive, view access on);
  - short written answers.
- **Repo:** `github.com/Nurendra07/algohire-parikshahub`, **public**.
- **Planned live URL:** `https://parikshahub.vaskuriindustries.com`, on a Hostinger VPS (see §9).
- **They grade, in this order:**
  1. correctness under failure (they run *their own* scenarios against the system);
  2. architecture;
  3. problem understanding;
  4. tests, runner and load test;
  5. judgement and honesty;
  6. code quality.
- **Follow-up:** shortlisted candidates walk Algohire through the code and change it live. The owner must be able to explain every line.

## 2. Working rules (also in CLAUDE.md, and they override defaults)

1. **Graphify first:** `graphify query "<q>"` before reading code; `graphify update .` after every change (`graphify-out/` is git-ignored).
2. **Approval gate:** propose a step, get the owner's OK, build it, explain it, record it in `docs/STATUS.md`.
3. **Never run `git commit` or `git push` unless the owner says so in that turn.** The permission check enforces this: a new commit needs fresh approval. After each step, suggest a commit message.
4. **Never commit secrets.** Only `.env.example` holds placeholders. Demo logins are deliberately public demo values. Real values live only in `.env.prod` on the server.
5. Keep `docs/STATUS.md` (sticky note and build log) current.
6. The owner wants to understand everything: explain plainly, in tables, with "what / why".

## 3. Business context (the brief, condensed)

**The setting**
- About 9 lakh applicants, 450 centres (200–1,200 seats per shift), 30 districts, 3 shifts over 2 days, 150 questions per shift.
- Paper answer sheets are scanned at 30 hubs, about 2 lakh a night.
- Marking: +1 correct / −0.25 wrong / 0 blank. A dropped question gives everyone +1; some questions accept several answers.
- Normalisation: `(raw − shift mean)/shift SD × overall SD + overall mean`, rounded to 2 dp.
- Merit ties are broken by fewer wrong answers, then earlier date of birth (ours adds: then lower roll number).
- Result day: about 20 lakh lookups in the first hour, and 9 lakh notifications in 30 minutes. SMS is limited to 100/s and drops 2% silently; WhatsApp is reliable but has late receipts.
- About 40 departments receive signed notices.

**Last year's failures became the invariants (each must hold at every moment)**
1. A fee is charged once; an upheld objection is refunded once.
2. No centre or shift is overfilled.
3. Each candidate has exactly one seat, and a re-run gives the same result.
4. No sheet is lost or scored twice.
5. Every mark traces to its sheet image, key version and normalisation version.
6. Results are published only when everything is scored against the final key; nobody sees them before the minute.
7. A correction is a new numbered revision with a reason.
8. A replaced or withdrawn card or selection is invalid everywhere, including its QR check.
9. Everyone is notified on at least one channel, never twice on one channel.
10. No one sees another candidate's data.

**Scenarios** are listed 1–18 in the brief and in `docs/solution.md` §6.

**Levels**
- **Minimum:** scenarios 1, 2, 4, 7, 10 + runner + solution document + one-command start.
- **Strong:** plus 3, 5, 9, 11, 12, 13, 16; property tests for invariants 2–4; a read model; deployment; operations numbers.
- **Outstanding:** plus 14, 15, 17, 18; tracing; holding up against their own scenarios.

**Deliverables**
- README;
- `docs/solution.md`, `docs/openapi.yaml`, `docs/events.md`, `docs/operations.md`;
- the live URL with a login per role;
- the video. The brief says "Not a tour of screens". It must cover:
  - the architecture;
  - one candidate through the events and queues;
  - scenario 4 or 11 live with a worker killed.

**Business rules and our assumptions (A1–A6):** see `docs/business-logic.md`. No clarifying email was sent; every decision is documented instead.

## 4. Architecture (what exists and where)

**Stack**
- Node 22, TypeScript, Express 5, Postgres 17 + Drizzle (a **schema and DB role per service**).
- Redis 7: **Streams** for events, **BullMQ** for jobs, AOF on.
- **SeaweedFS** as the S3 store; MinIO images are no longer pullable.
- React + Vite, vitest + fast-check, Docker Compose, Caddy in production.

**Backbone** (`packages/shared`)
- **Envelope:** `{id, type, version, producer, occurredAt, traceId, causationId, aggregateId, payload}`.
- **Outbox:** events are written in the same transaction as the state change; a relay uses `SKIP LOCKED` → XADD to `ev:<producer>`.
- **Consumer:** one group per service; an inbox table for de-duplication; batch processing with a one-by-one fallback; re-claim after 30 s idle; DLQ `dlq:<group>` after 5 tries; pinned versions via `EVENT_PIN`.
- **Queues:** BullMQ with retries, priorities (urgent 1 / bulk 10), `<queue>-dlq`, a global limiter, stalled-job recovery.
- **Clock:** `clock.now()` = real time + an offset shared in Redis. Set it with `POST results /admin/clock` or the controller UI.
- **Tracing:** `tracelog.ts` records spans in Redis `trace:<id>`, viewed with `runner trace <id>` or the controller UI.
- **Also:** `runService()` lifecycle, `prng`, the sheet file format, the storage helper.

**Services** (local port → owns)

| Service | Port | Owns / does |
|---|---|---|
| applications | 3101 | Applicants, fee status, demo seed, photo |
| payments | 3102 | Charges, attempts (store their traceId), refunds, reconciler + late audit |
| allocation | 3103 | Centres, seat rows, candidates, runs, amendment runs (centre cancel) |
| admitcards | 3104 | Cards (versioned), release runs, PDFs + QR, urgent reissue |
| scanning | 3105 | Resumable uploads, sheets, conflicts |
| scoring | 3106 | Keys, scores, re-score saga, review queue, objections, attendance + flags, normalisation, marks |
| results (builder) | 3107 | Revisions, readiness gate, merit hash, read model, departments + signed notices |
| results-api | 3108+ | Lookups **from Redis only**; scale with `RESULTS_API_REPLICAS` |
| notifications | 3120 | SMS/WhatsApp campaigns, delivery ledger, fallback, **alerts** (corrupt sheets, DLQ watcher) |
| **gateway + web UI** | **8000** | Role logins (HMAC cookie), `/api/gw/*`, serves `web/dist` |

**Workers:** `worker-allocation`, `worker-admitcards`, `worker-ingest` (v2 events), `worker-ingest-legacy` (v1, for scenario 17), `worker-scoring`, `worker-notify`.

**Simulators:** payment gateway (4001), scanning hub (4002), SMS/WhatsApp vendor (4003), departments (4004). Each has fault switches under `/admin`.

**Tools:** `runner` (scenario runner), `tests`, `loadtest` + `lb` (Caddy balancer over every results-api replica), `demo-seed` (one-shot), `bootstrap` (DB roles, buckets).

**Full references:** `docs/solution.md` (architecture diagram, 13 decision records, scenario table), `docs/events.md`, `docs/openapi.yaml`, `docs/operations.md`.

## 5. Status: what's done

All scenarios pass in their own tests:

| Area | Scenarios |
|---|---|
| Minimum | 1, 2, 4, 7, 10 |
| Strong | 3, 5, 9, 11, 12, 13, 16; property tests (`allocation.property.test.ts`, mutation-checked; `property-04-uploads.test.ts`); read model; load test |
| Outstanding | 14, 15, 17, 18; tracing |

**Web UI:** a login per role. Each screen explains itself; the controller follows the exam in order (A health · B seats → cards → keys → results · C clock and trace).

**Docs:** README, solution, business-logic, events, openapi, operations, STATUS, **ui-demo-guide** (UI test steps and the 3-minute video script, dry-run verified).

**Measured numbers** (`docs/operations.md`):
- allocation of 9 lakh in about 90–100 s;
- about 217 cards/s with 3 workers;
- ingest about 1,000 sheets/s;
- lookups about 4,060/s per replica, about 10,400/s with 4;
- consumer about 1,000 events/s after batching.

**Last full suite:** 43/50. The 7 failures were 3 test bugs and 2 real bugs; all fixed, and every failed test re-passed on its own. **The full suite hasn't been re-run end to end since** (it takes about 25 min).

**Not built:**
- scenario 6 (download load while generating; the status endpoint exists);
- scenario 8 at 3,000 sheets (the queue and rule exist);
- the department screen showing one department's own posts (the data exists per department);
- an application-window close (late applicants after allocation);
- an OpenAPI lint (no linter was allowed or installed).

## 6. Bugs found and fixed (useful talking points)

1. The consumer committed each event separately (110/s); batching brought it to about 1,000/s.
2. A 10k-sheet manifest exceeded the 1 MB JSON limit; services can now set `jsonLimit`.
3. Stale statistics after a 9-lakh insert made invariant queries take minutes; now `ANALYZE` runs after each run.
4. Postgres's 65,535-parameter limit was hit in the results build; batches are now 3,000 rows.
5. Jobs could be queued before their transaction committed (admit-card reissue, notifications); the worker now retries until the row is visible.
6. A JS array in a raw SQL template expanded into a parameter list; replaced with `inArray`.
7. Runs could get stuck with no sweeper; sweepers now cover allocation, results, admit cards, ingest and scoring.
8. `docker compose run` reset scaled replicas, which invalidated an early load test; fixed with `scale:` in compose and `--no-deps`.
9. The payment callback broke the trace; attempts now store the traceId.
10. The live revision was chosen by latest publish time; it's now the highest revision number that is due.
11. The results-api cache was timed by the platform clock and froze after the clock moved back; it now uses `performance.now()`.
12. The hub's break never triggered with 64 KB chunks; the UI now sends 4 KB chunks.
13. The UI Release reused a window that already had cards (0 new); it now starts at a random point.
14. Test data overlapped roll-number ranges, giving candidates sheets in two shifts; scenario 15 now flags `shift_mismatch`.

## 7. Known gaps and limitations (be honest about these)

**How the demo and simulators behave**
- **Sheet "images" are a stand-in** (OMR text output, `packages/shared/src/sheet.ts`).
- **Seeded applicants count as paid** through an offline import.
- **Only `/admin/*` is protected.** Caddy puts operator basic auth on it, but candidate-facing service routes are also reachable through Caddy without a session; people should use the gateway.
- **Departments** are 5 seeded, 20 posts each, filled in id order. The department UI is one shared demo login.
- **Extra normalisation versions** accumulate (correct, but noisy).
- **The service `hello`** is scaffold code, still present. **`worker-ingest-legacy`** stays deliberately for scenario 17.

**Testing**
- **Scenario reruns with the same seed** on a used stack can collide; use a fresh stack or a new seed.
- **Test data accumulates on the stack:** many alerts, extra revisions, phantom roll numbers above 9 lakh from test uploads.

## 8. TODO (in priority order)

1. **Deploy to the Hostinger VPS** (§9). **Blocked on the owner:**
   - **add the SSH public key** in hPanel → VPS → Settings → SSH keys. (Done.)
   - **set the Cloudflare record to DNS only (grey cloud)**. It currently resolves to Cloudflare IPs.
   - Check with `ssh -o BatchMode=yes root@<VPS-IP> hostname` and `nslookup parikshahub.vaskuriindustries.com 1.1.1.1` (it must show the VPS IP).
2. **Fresh-clone check:** `docker compose down -v && docker compose up -d --build`. Watch `demo-seed` complete, then `runner invariants` and `runner candidates`. The empty-stack `demo-seed` path has never been tested.
3. **Re-run the full suite** (`docker compose run --rm tests`, about 25 min, in the background) and record the result in STATUS.
4. **Video** (the owner records it) using `docs/ui-demo-guide.md` §3. **Before recording:**
   - acknowledge all alerts;
   - put the clock on real time;
   - scale `worker-admitcards` to 3.
5. **Submission form written answers:** draft them (design, decisions, what was left out, AI use: see solution.md §9).
6. Nice-to-have, if time allows:
   - an application-window close;
   - a per-department login showing its own selections;
   - removing the `hello` service;
   - a small scenario 6 test;
   - README live URL and video link once known.

## 9. Deployment plan (Hostinger VPS, one machine)

1. On the VPS (Ubuntu): install Docker + the compose plugin; open ports 80/443.
2. `git clone https://github.com/Nurendra07/algohire-parikshahub.git && cd algohire-parikshahub`.
3. Create **`.env.prod`** from `.env.example` with real values, never committed:
   - `DOMAIN=parikshahub.vaskuriindustries.com`;
   - all `DB_PW_*`, `PG_ADMIN_PASSWORD`, `S3_*`, `GATEWAY_WEBHOOK_SECRET`, `DEPT_SECRET_SEED`, `SESSION_SECRET`;
   - `ADMIN_USER` + `ADMIN_PASSWORD_HASH` (`docker run --rm caddy:2-alpine caddy hash-password --plaintext '<pw>'`);
   - `DEMO_STAFF=controller:...,reviewer:...,hub:...,department:...` (the demo logins we publish);
   - optionally `DEMO_APPLICANTS` (lower it if the VPS is small).
4. `docker compose -f compose.yml -f compose.prod.yml --env-file .env.prod up -d --build`. Only Caddy publishes 80/443, and HTTPS is automatic.
5. Seed and check: `docker compose logs -f demo-seed`, then `docker compose run --rm runner invariants` and `runner scenario 12` (so a result is live), then `runner candidates`.
6. Open the live URL in a private window and test every login. Put the URL in the README and the form.
7. To redeploy: `git pull && docker compose -f compose.yml -f compose.prod.yml --env-file .env.prod up -d --build`.

## 10. Commands cheat sheet

```bash
docker compose up -d --build                         # everything + demo data (DEMO_APPLICANTS=20000 for small)
docker compose logs -f demo-seed
docker compose run --rm tests                        # full suite (~25 min)
docker compose run --rm runner list | scenario N --seed S | all | property | invariants | candidates | trace <id>
docker compose build && docker compose run --rm runner scenario N   # REBUILD first after editing tests
RESULTS_API_REPLICAS=4 docker compose up -d && docker compose --profile tools up -d lb && docker compose run --rm --no-deps loadtest
docker compose up -d --scale worker-admitcards=3     # then: docker compose kill worker-admitcards (demo)
npm run typecheck && npx tsc --noEmit -p web/tsconfig.json && npm run db:generate   # after schema changes
```

**Web UI** at http://localhost:8000. Logins:
- controller / controller-demo
- reviewer / reviewer-demo
- hub / hub-demo
- department / department-demo
- candidates: from `runner candidates` (e.g. roll 680131, date of birth 1992-12-22)

## 11. Gotchas for the next session

**Running and testing**
- **Rebuild the image** (`docker compose build`) before `runner` or `tests` after editing code. Containers run the baked image, not the files on disk.
- **The Bash tool's foreground timeout is 10 min.** Run long suites with `run_in_background` and wait for the notification. Don't chain sleeps.
- **`docker compose run` resets dependencies to their compose `scale`.** Use `--no-deps` for load generators.
- **Platform clock:** tests jump it. If results look wrong, `POST localhost:3107/admin/clock {"now":null}`.
- **Normalisation needs every shift's review queue empty.** Tests resolve it via `/review` first.
- **The UI Release starts at a random point,** so its card count can be lower than requested.

**Editing and committing**
- **"File changed on disk" notices and CRLF warnings are line-ending noise.** `.gitattributes` enforces LF in the repo, and file content is fine.
- **Python edit scripts:** run them with `PYTHONUTF8=1`. Escape regex backslashes; a `\\n` inside Python turns into a real newline in the TS output.
- **Commits** need the owner's explicit "commit and push" in the same turn (the permission check). Commit in logical slices, with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- **Downloading and running npm tools** (e.g. `npx @redocly/cli`) was blocked by permissions.
