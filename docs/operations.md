# Operations

Every number marked **measured** comes from a run on the development machine: Docker Desktop on Windows, 16 vCPU, 8 GB RAM for Docker, everything on one host. Numbers marked **estimate** are projections from those measurements and are labelled as such.

## 1. The deployed setup

**Live at https://parikshahub.vaskuriindustries.com** since 6 Dec 2026, on a Hostinger VPS that also runs other production apps. ParikshaHub is therefore **isolated and capped**:

```
visitor ──▶ Cloudflare ──▶ host nginx :443 (certbot TLS, site parikshahub.conf)
                              │
                              ▼  127.0.0.1:7200 (the stack's only published port)
             ┌──────── systemd parikshahub.slice: 2.5 CPU, 7 GB RAM in total ────────┐
             │ Caddy ──┬── web UI + /api/gw/*  ──▶ gateway (sessions, roles, per-IP limits)
             │         ├── /api/results/*      ──▶ results-api (Redis read model only)
             │         └── every other /api/*  ──▶ raw services + simulators: operator basic auth
             │ internal network only: Postgres · Redis (AOF) · SeaweedFS · 6 worker kinds
             └──────────────────────────────────────────────────────────────────────────┘
```

| What | How |
|---|---|
| Folder and project | `/opt/parikshahub`, Docker project `parikshahub` (own network and volumes) |
| Entry point | Caddy on `127.0.0.1:7200` only (`compose.prod.yml` removes every other published port) |
| HTTPS | Host nginx + certbot (`deploy/nginx-parikshahub.conf`); Cloudflare in front |
| Resource cap | Every container has `cgroup_parent: parikshahub.slice` (`deploy/parikshahub.slice`: `CPUQuota=250%`, `MemoryMax=7G`). Under abuse ParikshaHub slows down; the other apps do not. |
| Secrets | `.env.prod` on the server only (mode 600): DB passwords per service, S3 keys, webhook and department secrets, session secret, operator login hash, live staff logins |
| Demo data | `demo-seed` with `DEMO_APPLICANTS=100000` (1 lakh) and `DEMO_SHEETS=3000`: the first 3,000 seated candidates get sheets, admit cards, final keys and a published result. 1 lakh were seated in 17 s on the server. |
| Public vs operator | Public: the web UI, `/api/gw/*` (role logins; 20 requests/s and 10 logins/min per IP) and `/api/results/*`. Everything else needs the operator login. |

**Deploy, operate, remove** (full steps in [deploy/README.md](../deploy/README.md)):

```bash
git clone https://github.com/Nurendra07/algohire-parikshahub.git /opt/parikshahub && cd /opt/parikshahub
cp deploy/parikshahub.slice /etc/systemd/system/ && systemctl daemon-reload
cp .env.example .env.prod && chmod 600 .env.prod      # set every value
docker compose -p parikshahub -f compose.yml -f compose.prod.yml --env-file .env.prod up -d --build
ph help                          # deploy/ph.sh, linked to /usr/local/bin/ph
bash deploy/reset-demo.sh        # wipe the data and seed again
bash deploy/teardown.sh <domain> # remove everything ParikshaHub, and nothing else
```

**`ph`** (`deploy/ph.sh`) runs operator commands from inside the containers, so it needs no open port and no password on the command line: `ph candidates`, `ph cards [release]`, `ph results`, `ph notify <revision>`, `ph campaigns`, `ph departments`, `ph invariants`, `ph status` (CPU and memory against the cap), `ph logs [service]`, `ph compose …`.

**`deploy/teardown.sh <domain>`** asks for confirmation, then removes the containers, volumes (all data), images, nginx site, certificate, slice and `/opt/parikshahub`.

**Not done on the demo server:** **no backups** (the data is seeded and can be regenerated with `reset-demo.sh`), a single VM (no failover), and no external monitoring beyond the in-app alerts (§9). A real exam would need all three.

**Why one VM:** it is the cheapest way to run the full stack at demo scale, and a reviewer can reproduce it exactly with one command. §6 shows how each part scales out.

## 2. Admit-card release (9 lakh cards, about 9 lakh downloads in 48 h)

**Measured:**

| What | Result |
|---|---|
| Planning (page through allocation and applicant lookup, write card rows) | Included in the run times below |
| 1 worker × concurrency 2 | 3,000 cards in 35.2 s → **about 85 cards/s** |
| 3 workers × concurrency 2 | 3,000 cards in 13.8 s → **about 217 cards/s** |
| A worker killed mid-chunk (exit 137) + Docker restart | 2,000 cards in 29–35 s; no gaps, no duplicates |
| PDF size | about 3–4 KB without a photo |

**Release plan (estimates):**
- **9 lakh cards** at 217/s take **about 69 min** with 3 workers on one 16-vCPU host. Rendering is CPU-bound and scales roughly linearly with workers until Postgres writes become the limit; 6 workers should give about 35 min.
- **Generate before release.** Run the release the night before. Downloads start only when the run is `completed`, so nobody sees a half-finished release.
- **Downloads (9 lakh in 48 h):** an average of about 5 per second; a guessed peak of 10× the average is about 50 per second.
  - Each download is one indexed lookup plus an S3 GET, which one service replica handles easily.
  - What breaks first is **bandwidth on a single VPS**, not CPU (50/s × 4 KB is tiny; with 100 KB photos it is 5 MB/s).
  - At real scale, put the PDFs behind a CDN with signed URLs.
- **During generation, "where is my card?"** costs one indexed query (and a count for "how many ahead").
- **Reissues** (scenario 5) use priority 1 against bulk 10, so they jump the queue.

**What fails, and what happens:**
- *Worker dies:* its job's lock expires (20 s) and the job is re-dispatched (up to 5 stalls). Then its retries run out, it goes to the DLQ, and the 30 s sweeper re-queues chunks that still hold queued cards.
- *Storage down:* chunk jobs fail and retry with back-off. Cards stay `queued`, and nothing is marked ready without its PDF.

## 3. Scanning nights (2 lakh sheets from 30 hubs)

| What (measured) | Result |
|---|---|
| Upload of 10,000 sheets, chunks of 256 KB | 1.5 s on the local network |
| Upload + ingest of 10,000 sheets, 1 worker | 34 s before → **9.8 s** after writing images 25 at a time (**about 1,000 sheets/s**) |
| 2 lakh sheets | **about 3.5 min** of ingest per worker (estimate) |

Real sheet images are about 100 KB, not the stand-in files' ~220 bytes, so storage bandwidth, not CPU, would dominate. 2 lakh × 100 KB = 20 GB a night, about 2 MB/s over an 8-hour window. Hubs resume from the server's byte offset, so a poor network costs time, never data.

## 4. Allocation and scoring

| What (measured) | Result |
|---|---|
| Seed 450 centres / 9.54 lakh seat rows | 35 s |
| Seed 9 lakh applicants (rows + outbox) | 193 s (about 4,660/s) |
| 9 lakh `applications.confirmed` events consumed by allocation | about 16 min (110/s → about 1,000/s after batching) |
| Allocation algorithm, 9 lakh, in memory | 11–16 s |
| **Live allocation run, 9 lakh, through the worker** (load, compute, one-transaction write, ANALYZE) | **about 90–100 s** |
| Allocation invariant check at 9 lakh (after ANALYZE) | 0.2–6 s |
| Re-score saga (key revision) over 21,734 sheets, then normalise | under 20 s end to end |

**Estimate:** re-scoring 3 lakh sheets (one shift) uses 300 chunks of 1,000. At the observed rate, about 2 min per worker. Normalising 9 lakh marks in one transaction should take about 1–2 min, dominated by the 9-lakh-row insert, like allocation.

## 5. Result day

**Built:** the results builder, `results-api` (lookups from the Redis read model only), notifications (SMS with a WhatsApp fallback) and signed department notices.

### Lookups: measured (`load/results-lookup.ts`, autocannon)

The test uses real roll number + date of birth pairs, 10% of them with a wrong date of birth (correctly answered 404). The revision holds 25,295 results.

| Setup | Lookups/s | p50 | p99 | Errors |
|---|---|---|---|---|
| 1 `results-api` replica, direct, 100 connections | **about 4,060** | 24 ms | 39 ms | 0 |
| 1 replica via Caddy, 1 generator: 10 / 50 / 100 / 200 connections | 3,250 / 3,521 / 3,598 / 3,561 | 2 / 14 / 27 / 54 ms | 5 / 20 / 41 / 80 ms | 0 |
| **4 replicas** via Caddy (`dynamic a` upstreams), 3 generators × 100 connections | **about 10,400** (3,285 + 3,332 + 3,758) | 18–23 ms | 294–352 ms | 0 |

- **Target:** 20 lakh lookups in the first hour is about 555/s on average. With 10× bursts, about 5,500/s.
- **Headroom:** 4 replicas give about 19× the average and about 2× a 10× burst, on one development machine.
- **Where it starts to struggle:** at about 300 concurrent connections, p99 rises to about 0.3 s. At that point every lookup process (one Node thread each) is at about 110% CPU and the single Caddy balancer at about 2.9 cores. Redis is at only about 40%. Adding `results-api` replicas helps until the balancer saturates; beyond that, add a CDN or load balancer in front (results are the same for everyone at a given revision, and cacheable per roll number).
- **A measurement trap we hit:** `docker compose run` resets dependencies to their configured scale. Our first "4 replica" runs silently ran on 1. Replicas are now set with `RESULTS_API_REPLICAS=4` (a persistent `scale:` in compose), and load generators run with `--no-deps`.

**Survives scoring being down:** `results-api` gets only `REDIS_URL`. It has no database or scoring address, so stopping scoring, the results builder or Postgres cannot affect lookups (`docker compose stop scoring worker-scoring results`).

### Notifications: measured (scenario 13), 9 lakh in 30 min needs about 500/s

**Measured** (`tests/scenario-13-notifications.test.ts`, scaled to 3,000 recipients against the vendor simulator with the brief's real limits):

| What | Result |
|---|---|
| SMS send rate at the vendor | **peak exactly 100/s** (BullMQ global limiter on `notify-sms`; vendor 429s are retried, never duplicated) |
| SMS silently dropped by the vendor (2%) | 60 of 3,000, every one reached on **WhatsApp** after the receipt timeout |
| Reached on at least one channel | 3,000 / 3,000 (0 unreached) |
| Duplicates on any channel | **0**, by the vendor's own ledger and by `GET /admin/invariants` (invariant 9) |

**How it works:** `POST /admin/campaigns {revision}` reads the revision's roll numbers from results (by reference, 5,000 per page) and phones from applications, and creates one SMS delivery per candidate, UNIQUE(campaign, candidate, channel). `worker-notify` sends them with the delivery id as the vendor's `clientRef` (so the vendor de-duplicates too). Receipts arrive at `POST /webhooks/:channel`. Every 2 s, an SMS still without a receipt after the timeout (10 min by default) gets one WhatsApp delivery. Centre changes (scenario 3) use the same ledger: one SMS per moved candidate.

**At 9 lakh:**
- SMS alone at 100/s takes **2.5 hours**. The 30-minute target needs about 500/s, so it needs WhatsApp (limiter 400/s in `worker-notify`) or a second SMS vendor in parallel. That trade-off (cost against speed) is the board's to make; the code already runs both queues side by side.
- The ledger is 9 lakh rows per channel, written in batches of 5,000; the fallback check is an indexed query per campaign.

### Department notices (scenario 14)

- Each revision build records every department's selection (5 seeded departments, 20 posts each, filled in merit order). A department whose selection changed gets a notice row in the results service's per-department outbox, with a gap-free sequence number.
- A loop delivers due notices every 2 s, oldest sequence first, signed with HMAC-SHA256. A department that is down only delays its own notices: back-off 30 s × 2^attempts, capped at 6 h, on the platform clock, for up to 7 days (then `gave_up`, visible in `GET /admin/departments`).
- **Measured** in `tests/scenario-14-corrected-revision.test.ts`: a correction changed 26,075 results; two departments answered 503 for a day of platform time and received their notice when they came back; each department was told exactly once, every signature verified, no sequence gaps.
- Operators see it with `ph departments` or `GET /api/results-admin/admin/departments`.

## 6. What scales, and what breaks first

| Component | How it scales | Breaks first when… |
|---|---|---|
| Services (stateless) | `--scale <service>=N` behind Caddy | CPU on the single VM |
| Workers | `--scale worker-<kind>=N`; BullMQ spreads jobs | Postgres write throughput (big transactions) |
| Event consumers | More replicas share a consumer group | Per-event transactions: solved by batching (about 1,000/s per service now) |
| Postgres | Vertical first; read replicas for lookups; split databases per service later (schemas are already separate) | Large single-transaction writes (9 lakh rows); WAL volume |
| Redis | Vertical; AOF on | Memory if streams aren't trimmed (they grow with events) |
| Object storage | SeaweedFS volumes; a CDN for downloads | Bandwidth |

## 7. How queues drain

- Queues absorb bursts, and workers pull at their own concurrency, so a slow downstream (gateway, storage, vendor) makes work **wait in Redis** rather than flood it.
- Retries use exponential back-off. After the last attempt a job goes to `<queue>-dlq` (and an event to `dlq:<group>`) and is never silently dropped.
- Sweepers re-queue work a crash left behind: every 30 s for admit cards, ingest and scoring, every 60 s for allocation runs and result builds (which also rewrite a missing read model). Stable job ids stop them creating duplicates.
- A dead-lettered event or job raises a controller alert within 15 s (§9).
- To drain faster, scale the worker kind. To pause, stop it: jobs wait safely.

## 8. How marks and money stay correct

**Money:**
- a fee is UNIQUE per applicant;
- only one payment attempt can be open at a time;
- the status query is the truth;
- a refund is UNIQUE per captured attempt;
- the late audit runs for 48 h;
- `GET /admin/invariants` proves the net capture per charge is at most 1.

**Marks:**
- answer keys and normalisation are versioned data;
- a score is unique per (sheet, key version);
- each normalisation commits all its marks in one transaction;
- every mark traces to its sheet image, key version and normalisation version;
- a shift's normalisation waits for its review queue.

**Proof:** `docker compose run --rm runner invariants` checks every service.

## 9. Monitoring and alerts (what exists, what's planned)

**Exists**
- Structured JSON logs with `traceId` on every line, and trace spans in Redis (`trace:<id>`), so one id follows a flow across services, events and jobs (`runner trace <id>`, controller UI).
- `/health` and `/admin/invariants` on every service; the controller screen shows them live.
- Run endpoints that show progress and *why* a saga is waiting (`lastError`).
- **Alerts in the app** (notifications service, controller and hub Alerts panels, acknowledged by a person):
  - a **corrupt sheet** → one alert per sheet to the controller and the hub (scenario 16);
  - a **dead-letter watcher** every 15 s over every `dlq:<group>` stream and every `<queue>-dlq` BullMQ queue → a critical alert per new high-water mark (scenario 16).
- `ph status`: containers, CPU and memory against the slice cap.

**Planned (not built)**
- Paging (email, phone) instead of an in-app panel.
- Outbox rows unpublished for more than 1 min → relay stuck.
- Stream lag per consumer group (`XINFO GROUPS`) above a threshold.
- A rescore run with `lastError` set for more than 15 min (for example, the review queue blocking normalisation).
- Department notices still pending after 1 hour.
- Disk use for Postgres, Redis and storage above 80%; certificate expiry (certbot renews automatically).

## 10. Rough monthly cost

| Item | Cost |
|---|---|
| **Demo, as deployed:** ParikshaHub shares a Hostinger VPS that already runs the owner's other apps, capped at 2.5 vCPU / 7 GB | **₹0 extra.** A dedicated VPS of that size (Hostinger KVM class, 4 vCPU / 8–16 GB) costs roughly US$10–25 a month. |
| Domain and TLS | Subdomain of an owned domain; Let's Encrypt (certbot) is free |
| Production estimate: 3 app VMs + managed Postgres (HA) + managed Redis + object storage 1 TB + CDN for result day and card downloads | about US$600–1,200 / month, with result-day bursts on top |
| SMS: 9 lakh × about ₹0.15–0.25 | about ₹1.4–2.3 lakh per result day (vendor-dependent) |
| WhatsApp fallback for about 2% plus unreached | small, but per-message pricing is higher than SMS |

These are order-of-magnitude estimates for planning, not quotes.
