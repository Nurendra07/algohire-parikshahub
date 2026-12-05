# Operations

Every number marked **measured** comes from a run on the development machine: Docker Desktop on Windows, 16 vCPU, 8 GB RAM for Docker, everything on one host. Numbers marked **estimate** are projections from those measurements and are labelled as such.

## 1. The deployed setup

**One VPS running the same `docker compose` stack**, with Caddy in front:

```
internet ──443──▶ Caddy (automatic HTTPS, Let's Encrypt)
                   ├── /api/<service>/*  ──▶ the 6 services
                   ├── /api/sim-*/*      ──▶ simulators
                   └── /admin/*          ──▶ operator basic auth
internal network only: Postgres · Redis (AOF) · SeaweedFS · 4 kinds of worker
```

**How it's deployed:**
1. `git clone` the repo onto the server.
2. Create `.env.prod` on the server only. It holds every password and secret, and is never committed.
3. `docker compose -f compose.yml -f compose.prod.yml --env-file .env.prod up -d --build`.

`compose.prod.yml` removes every published port except Caddy's 80 and 443.

- **Host:** Hostinger VPS (189.72.148.42), at `https://parikshahub.vaskuriindustries.com`. *Status: not deployed yet; waiting for SSH access and DNS.*
- **Why one VM:** it is the cheapest way to run the full stack at demo scale, and a reviewer can reproduce it exactly with one command. §6 shows how each part scales out.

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

**Built:** results builder + `results-api` (lookups from the Redis read model only). **Notifications are not built yet**, so the 9-lakh-SMS figures below are a plan.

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

### Notifications (designed, not built): 9 lakh in 30 min, about 500/s needed
- SMS is capped at 100/s, so it alone takes **2.5 hours**. The 30-minute target needs WhatsApp (or a second SMS vendor) in parallel. That trade-off (cost against speed) is the board's to make.
- Plan: a BullMQ queue per vendor with a rate limiter, and a ledger UNIQUE(candidate, channel, message) so nothing is sent twice on a channel. Anyone with no delivery receipt within the timeout gets WhatsApp.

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
- Sweepers every 30 s (admit cards, ingest, scoring) re-queue work a crash left behind. Stable job ids stop them creating duplicates.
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
- Structured JSON logs with `traceId` on every line, so one id follows a flow across services and workers.
- `/health` on every service.
- `/admin/invariants` on every service.
- Run endpoints that show progress and *why* a saga is waiting (`lastError`).

**Planned alerts**
- Any `/admin/invariants` with `ok=false` → page.
- DLQ length > 0 (BullMQ `<queue>-dlq`, stream `dlq:<group>`) → page.
- Outbox rows unpublished for more than 1 min → relay stuck.
- Stream lag per consumer group (XINFO GROUPS) above a threshold.
- A rescore run with `lastError` set for more than 15 min (for example, the review queue blocking normalisation).
- Disk use for Postgres, Redis and storage above 80%.
- Certificate expiry (Caddy renews automatically).

## 10. Rough monthly cost

| Item | Estimate |
|---|---|
| Demo: one VPS (Hostinger KVM, 4–8 vCPU / 8–16 GB) | about US$10–25 / month (check the actual plan) |
| Domain | already owned (subdomain) |
| Production estimate: 3 app VMs + managed Postgres (HA) + managed Redis + object storage 1 TB + CDN for result day and card downloads | about US$600–1,200 / month, with result-day bursts on top |
| SMS: 9 lakh × about ₹0.15–0.25 | about ₹1.4–2.3 lakh per result day (vendor-dependent) |
| WhatsApp fallback for about 2% plus unreached | small, but per-message pricing is higher than SMS |

These are order-of-magnitude estimates for planning, not quotes.
