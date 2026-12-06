# ParikshaHub: solution document

ParikshaHub runs a recruitment exam from application to marks. It covers 9 lakh applicants, 450 centres, 3 shifts, scanned answer sheets and revised answer keys. The platform is a set of services that each own their data and talk only through events and queues.

This document covers what we derived from the brief, what we decided and why, what works, and what doesn't yet.

- The plain-language rulebook (every business rule and assumption) is [business-logic.md](business-logic.md).
- Events and queues are in [events.md](events.md), HTTP endpoints in [openapi.yaml](openapi.yaml), and operations and numbers in [operations.md](operations.md).

---

## 1. What we built first, and why

The brief scores **correctness under failure first**. We therefore built the parts where money, seats, sheets and marks can go wrong, end to end, each with an automated failure test:

| Order | Area | Why first |
|---|---|---|
| 1 | Messaging backbone (outbox, inbox, streams, queues, clock, trace) | Every invariant depends on "state and events never disagree" and "duplicates are harmless". Built and tested once, reused everywhere. |
| 2 | Payments (scenario 1) | Last year's double-charging; money must be exactly right. |
| 3 | Allocation (scenario 2) | Overfilled centres last year; the result must be deterministic at 9 lakh. |
| 4 | Admit cards (scenario 4) | A long bulk job with crashes in the middle. |
| 5 | Scanning (scenario 7) | Poor networks and duplicate uploads; no sheet may be lost or counted twice. |
| 6 | Scoring (scenario 10) | Last year a revised key reached only 2 of 3 shifts; this needs a long-running, resumable process. |

**Built later, in priority order:** objections (scenario 9), the scoring crash test (11), results with a read model (12), property tests, and the lookup load test.

Then notifications (scenario 13), the photo reissue (5) and centre cancellation (3).

**Then the Outstanding level:** signed department notices for corrected revisions (14), late attendance (15), corrupt-sheet alerts and the dead-letter watcher (16), event versions side by side (17), the merit rebuild (18) and cross-service tracing. Last came the web UI with a login per role, and the isolated VPS deployment.

What is still not built is listed honestly in §7. A working core with honest tests was always worth more to us than a broad surface that doesn't hold under failure.

---

## 2. Requirements we derived

Each requirement is derived from a stakeholder quote or a fact in the brief.

**Fees**
- **R1.** The fee is charged at most once per applicant, even if the gateway times out, the callback and status query disagree, callbacks are duplicated or late, or the candidate clicks Pay repeatedly.
- **R2.** Money captured by mistake is refunded exactly once.

**Allocation**
- **R3.** Capacity is per centre **per shift**; it is never exceeded, under any concurrency.
- **R4.** Accessibility needs (ground floor; a scribe in the same room) are met before preference order is applied.
- **R5.** Allocation is a pure function of its input: the same data gives a byte-identical result, provable by hash.

**Admit cards**
- **R6.** Bulk generation survives worker death with no gaps and no duplicates.
- **R7.** A replaced card is invalid everywhere, including its QR check.
- **R8.** A candidate can always see where their card is, even while generation runs.

**Scanning**
- **R9.** Uploads are resumable at the byte level, and a torn chunk is detected.
- **R10.** A sheet is recorded once, whatever is re-uploaded. A different sheet carrying a known barcode is never overwritten.
- **R11.** Unreadable sheets go to people. Corrupt sheets are recorded and flagged, never dropped.

**Scoring**
- **R12.** Answer keys and normalisation are versioned data. Every mark traces to its sheet image, key version and normalisation version.
- **R13.** A key revision re-scores **every** sheet of the shift, re-normalises **all** shifts, and resumes after any failure. Nothing is half-published.
- **R14.** A candidate can see, per question, why their marks changed.

**Platform**
- **R15.** Time is injectable (publication minute, deadlines).
- **R16.** Every request, job and event carries one trace id.
- **R17.** No service reads another's database.

**Publication and revisions**
- **R18.** Results are published only when the readiness gate passes: every shift's key is final and is the latest, no sheet awaits review, and every scorable sheet is in the normalisation. Nobody sees a revision before its announced minute on the platform clock.
- **R19.** A correction is a new numbered revision with a reason. The live revision is the highest-numbered one whose minute has passed. A lost merit list can be rebuilt from history and must match the hash recorded at publication.
- **R20.** Result lookups keep working while scoring, the results builder or Postgres is down.

**Notifications**
- **R21.** Every candidate is reached on at least one channel and never twice on one channel, within the SMS vendor's 100/s limit and despite its 2% silent drops.
- **R22.** Anything that needs a person (a corrupt sheet, a dead-lettered event or job) raises an alert rather than failing silently.

**Departments**
- **R23.** A department whose selection changes gets one signed, sequenced notice per revision, in order and exactly once, even if its server was down for a day.

**Privacy and exposure**
- **R24.** No one sees another candidate's data. A candidate's identity comes from the session; a result lookup needs roll number + date of birth and returns no personal details; the QR check shows a masked name; the department view shows ranks and roll numbers only.
- **R25.** On the public deployment, raw service and simulator APIs are operator-only, and the public entry points are rate-limited per IP.

**Change**
- **R26.** An event's shape can change while old and new producers and consumers run side by side.

---

## 3. Conflicts and open questions, and what we decided

| Where people disagree, or the brief is silent | Decision |
|---|---|
| Gateway callback vs status query disagree | **The status query is the truth.** A callback only triggers a status check. A reconciler resolves unknown outcomes. |
| Candidate retries while the first payment's outcome is unknown | **One open attempt per charge** (a DB partial unique index). A retry first asks the gateway about the open attempt. |
| The gateway says "failed", money is captured later, and the callback is lost | A **late audit** re-checks failed attempts for 48 h. Extra captures are refunded once. |
| "By preference then application time" vs accessibility | Accessibility first, on ground-floor seats; then preference order for everyone else. |
| All 3 preferred districts full | Seat in the lowest-numbered district with space and report it (`prefRank 0`): 0.2% of candidates at 9 lakh. |
| Does a scribe use a seat? | Yes, a second ground-floor seat in the same centre and shift (assumption A4). |
| Scoring vs sheets waiting for human review (scenario 8: "decide when it must wait") | Scoring never waits. **A shift's normalisation must wait**: one missing sheet changes the shift mean and SD. |
| Same batch uploaded twice | Recognised by fingerprint before any byte is sent, and also de-duplicated per sheet by barcode. |
| Same barcode, different content | Kept aside as a **conflict** for a person; the first copy is never overwritten. |
| Seeding 9 lakh applicants for the demo | Seeded applicants count as paid through an offline import, so payments doesn't open 9 lakh charges. Real applicants use the full payment flow. |
| Chairman: "never wrong" vs "on the minute" | Correctness wins: publishing is refused (409, with the reasons) until the readiness gate passes; only then is a revision scheduled for its minute. |

The full list of assumptions (A1–A6) is in [business-logic.md](business-logic.md#assumptions-not-confirmed-by-algohire-the-brief-leaves-them-open). We did not email the board; every decision is written down instead.

---

## 4. Architecture

Three views: the **system** (every component and how they talk), the **reliability path** (what happens to a message when something fails), and the **deployment** (how it runs on the VPS).

### 4.1 System view

```mermaid
flowchart LR
  U(["Browser: candidate, controller, reviewer, hub, department"])
  subgraph edge["Edge (production)"]
    NGX["host nginx: TLS by certbot"]
    CAD["Caddy: operator basic auth on raw /api/service/*"]
  end
  subgraph pub["Public entry points"]
    GWY["gateway + web UI: HMAC session cookie, role checks, per-IP rate limits"]
    RAPI["results-api x N: lookups from Redis only"]
  end
  subgraph svc["Services: each owns a Postgres schema + DB role, outbox + inbox"]
    HEL["hello (scaffold)"]
    APP[applications]
    PAY[payments]
    ALL[allocation]
    ADM[admitcards]
    SCN[scanning]
    SCO[scoring]
    RES["results: revisions, read model, department notices"]
    NOT["notifications: campaigns, alerts, DLQ watcher"]
  end
  subgraph wrk["BullMQ workers: same schema + role as the owning service"]
    WA[worker-allocation]
    WC[worker-admitcards]
    WI["worker-ingest: emits event v2"]
    WIL["worker-ingest-legacy: emits event v1"]
    WS[worker-scoring]
    WN[worker-notify]
  end
  subgraph sims["Simulators: fault switches under /admin"]
    SGW[payment gateway]
    SHB[scan hub]
    SMS["SMS / WhatsApp vendor"]
    SDP["department servers x5"]
  end
  subgraph infra["Infrastructure"]
    PG[("Postgres 17: one schema per service")]
    RD[("Redis 7, AOF: Streams ev:producer, BullMQ, results read model, trace spans")]
    S3[("SeaweedFS S3: sheet images, admit-card PDFs, photos")]
  end

  U --> NGX --> CAD
  CAD --> GWY
  CAD -- "/api/results/*" --> RAPI
  CAD -.->|"operator login only"| PAY
  GWY -- "role-checked calls" --> SCO
  GWY --> RES
  RAPI --> RD

  APP -- applications.submitted --> PAY
  PAY -- payments.succeeded --> APP
  PAY -- "payments.succeeded (objection fee)" --> SCO
  SCO -- "objection_raised / objection_upheld" --> PAY
  APP -- applications.confirmed --> ALL
  APP -- applications.photo_updated --> ADM
  ALL -- "allocation.published / seat_changed" --> ADM
  ALL -- allocation.seat_changed --> NOT
  WI -- "scanning.sheet_received v2" --> SCO
  WIL -- "scanning.sheet_received v1" --> SCO
  WI -- "sheet_received, read as v1" --> NOT

  ALL -.->|"allocation"| WA
  ADM -.->|"admitcards"| WC
  SCN -.->|"ingest"| WI
  SCN -.->|"ingest"| WIL
  SCO -.->|"scoring"| WS
  NOT -.->|"notify-sms / notify-whatsapp"| WN

  RES -- "readiness + marks by reference (HTTP)" --> SCO
  NOT -- "recipients by reference (HTTP)" --> RES
  RES -- "read model" --> RD
  RES -- "signed, sequenced notice" --> SDP
  WN -- "send, 100/s limiter" --> SMS
  SMS -- "receipt /webhooks/channel" --> NOT
  PAY -- "order / status / refund" --> SGW
  SGW -- "signed callback" --> PAY
  SHB -- "chunked, resumable upload" --> SCN
  WC --> S3
  WI --> S3
  svc --- PG
  svc --- RD
```

- **Solid arrows with an event name** go **outbox → relay → Redis stream `ev:<producer>` → consumer group with inbox** (§4.2). Dotted arrows are BullMQ queues, labelled with the queue name. Arrows marked HTTP are synchronous calls between services' APIs, never into another schema.
- The ingest workers write `scanning.sheet_received` into **scanning's** outbox (they run inside scanning's boundary). `worker-ingest-legacy` runs with `SHEET_EVENT_VERSION=1` for scenario 17; `notifications` runs with `EVENT_PIN=scanning.sheet_received@1`, so it reads v2 events in their v1 shape.
- Every service also exposes `/health`, `/admin/invariants`, and records trace spans in Redis (`trace:<id>`). The gateway calls every service (only two arrows are drawn); Caddy's operator-only route reaches every raw service and simulator API (one arrow drawn).
- **No consumer listens to** `payments.refunded`, `admitcards.run_completed`, `admitcards.invalidated`, `scoring.key_published`, `scoring.marks_revised` or `results.revision_ready`: they are recorded for audit and tracing. Bulk data is read by reference instead (see below).

### 4.2 Reliability path

```mermaid
flowchart TB
  subgraph ev["Events: Redis Streams"]
    direction TB
    E1["Business change + outbox row, in ONE transaction"]
    E2["Relay in every replica: FOR UPDATE SKIP LOCKED, batches of 200"]
    E3["XADD ev:producer, then mark published"]
    E4["Consumer group per subscribing service: XREADGROUP up to 200"]
    E5{"Handler OK?"}
    E6["Inbox row + handler writes, one transaction; natural UNIQUE keys and ON CONFLICT"]
    E7["XACK"]
    E8["Left pending: idle over 30 s, XPENDING + XCLAIM by any replica"]
    E9{"5 deliveries?"}
    E10["Copied to dlq:group and acked, so it never blocks the rest"]
    E11["DLQ watcher in notifications, every 15 s: critical alert to the controller"]
    E1 --> E2 --> E3 --> E4 --> E5
    E5 -- yes --> E6 --> E7
    E5 -- "no: batch falls back to one by one" --> E8 --> E9
    E9 -- no --> E4
    E9 -- yes --> E10 --> E11
  end
  subgraph jb["Jobs: BullMQ"]
    direction TB
    J1["Queue with priority: urgent 1, normal 5, bulk 10"]
    J2["Worker; optional global rate limiter, e.g. notify-sms 100/s"]
    J3{"Job OK?"}
    J4["Retry with exponential back-off, 5 attempts by default"]
    J5["Copied to queue-dlq after the last attempt"]
    J6["Worker died: lock expires, job stalls and goes to another worker, up to 5 times"]
    J7["Sweepers re-queue runs a crash left behind: cards, ingest, scoring 30 s; allocation, results 60 s"]
    J1 --> J2 --> J3
    J3 -- no --> J4 --> J2
    J4 -- "attempts used up" --> J5
    J2 -.->|"crash"| J6 --> J2
    J5 --> J7 --> J1
  end
  subgraph dp["Department notices"]
    direction TB
    D1["Revision build transaction: selection per department, notice row in dept_notifications, gap-free seq"]
    D2["Delivery loop every 2 s, oldest seq first; seq N+1 never before N"]
    D3["POST with HMAC-SHA256 signature, delivery id and seq headers"]
    D4{"2xx?"}
    D5["delivered"]
    D6["Back-off 30 s x 2^attempts, capped at 6 h, on the platform clock; gave_up after 7 days"]
    D1 --> D2 --> D3 --> D4
    D4 -- yes --> D5
    D4 -- no --> D6 --> D2
  end
  subgraph nt["Notifications"]
    direction TB
    N1["Campaign: one SMS delivery per candidate, UNIQUE campaign + candidate + channel"]
    N2["worker-notify sends at up to 100/s; clientRef = delivery id"]
    N3{"Receipt before the timeout?"}
    N4["delivered"]
    N5["One WhatsApp delivery, same UNIQUE key"]
    N1 --> N2 --> N3
    N3 -- yes --> N4
    N3 -- "no: silent drop" --> N5 --> N4
  end
```

- **Duplicates are harmless at every step.** The relay can publish a row twice (crash after `XADD`, before commit); the inbox absorbs it. A job can run twice; stable job ids, primary keys and conditional updates absorb it. A department can receive a notice twice; it ignores a delivery id it has seen. A vendor can be asked twice; it de-duplicates on `clientRef`.
- **Nothing is dropped silently.** A poison event lands in `dlq:<group>`, a failed job in `<queue>-dlq`, and the dead-letter watcher turns either into an alert in the controller's Alerts panel (scenario 16).
- **Names in the code:** `packages/shared/src/outbox.ts` (relay), `consumer.ts` (groups, inbox, re-claim, DLQ, `EVENT_PIN`), `queue.ts` (priorities, retries, DLQ, stalled jobs, limiter); `services/results/src/departments.ts`; `services/notifications/src/index.ts` (fallback loop, DLQ watcher).

### 4.3 Deployment view

```mermaid
flowchart LR
  V(["Visitor"]) --> CF["Cloudflare"]
  CF --> NG["Host nginx :443, certbot TLS; site parikshahub.conf"]
  subgraph slice["systemd parikshahub.slice: 2.5 CPU, 7 GB cap; Docker project parikshahub in /opt/parikshahub"]
    CDY["Caddy on 127.0.0.1:7200, plain HTTP"]
    GW2["gateway + web UI"]
    RA2["results-api"]
    RAW["services and simulators"]
    WK2["6 worker kinds"]
    DATA[("Postgres, Redis, SeaweedFS: internal network only")]
    CDY -- "UI and /api/gw/*" --> GW2
    CDY -- "/api/results/*" --> RA2
    CDY -- "other /api/*: operator basic auth" --> RAW
    GW2 --> RAW
    RAW --> DATA
    WK2 --> DATA
    RA2 --> DATA
  end
  OTHER["Other apps on the same VPS: untouched"]
  NG --> CDY
  NG --> OTHER
```

- `compose.prod.yml` removes every published port except Caddy's, which binds only to `127.0.0.1:7200`; the host's nginx is the only way in. Every container runs with `cgroup_parent: parikshahub.slice`, so ParikshaHub's total CPU and memory are capped and it cannot starve the other apps on the machine.
- Secrets exist only in `.env.prod` on the server. Operator commands go through `deploy/ph.sh` (`ph`), which reaches services from inside Docker. `deploy/teardown.sh` removes everything ParikshaHub and nothing else. Details: [operations.md §1](operations.md#1-the-deployed-setup) and [deploy/README.md](../deploy/README.md).

### Service and worker boundaries, and why

| Component | Owns | Why separate |
|---|---|---|
| applications | Applicant profile, fee status, photo | Identity and eligibility change for different reasons than money or seats. |
| payments | Charges, attempts, refunds (exam fee and objection fees), reconciler, late audit | **All money in one place**, so invariant 1 is enforced by one set of constraints. Objection fees reuse it. |
| allocation | Centres, seat rows, candidate copy, runs, assignments, amendment runs | Capacity and determinism are its own invariants; it is a heavy batch job. |
| admitcards | Card versions, release runs, PDFs, QR verification | Generation peaks (9 lakh cards) and download peaks need to scale apart from allocation. |
| scanning | Uploads, parts, sheets, conflicts | Faces unreliable networks: a byte-level protocol unrelated to scoring. |
| scoring | Key versions, scores, review queue, objections, attendance and flags, normalisation versions, marks | Versioned data and the re-score saga; results reads its marks by reference. |
| results (builder) | Revisions, readiness gate result, merit entries and hash, department selections and notices | Publication is its own decision with its own invariants (6, 7) and must not share a failure domain with scoring. |
| results-api | Nothing: it reads the Redis read model only | Result day is 20 lakh lookups an hour; it scales out alone and keeps answering when scoring, the builder or Postgres is down (it has only `REDIS_URL`). |
| notifications | Campaigns, delivery ledger, receipts, fallback; operator alerts | Vendor limits and receipts are a slow, external concern; one ledger enforces invariant 9. |
| gateway | No tables: HMAC-signed session cookies, roles, per-IP rate limits; serves the web UI | One place to enforce "who may see what" (invariant 10), so services stay role-agnostic. |
| hello | A ping table | Scaffold that proved the backbone; still present, used by nothing. |

| Worker | Runs inside the boundary of | Queue |
|---|---|---|
| worker-allocation | allocation | `allocation` |
| worker-admitcards | admitcards | `admitcards` |
| worker-ingest, worker-ingest-legacy | scanning | `ingest` (both on the same queue; v2 and v1 events) |
| worker-scoring | scoring | `scoring` |
| worker-notify | notifications | `notify-sms` (100/s), `notify-whatsapp` (400/s) |
| *(in-process)* | results | `results` (revision builds) |

**Workers** sit inside the boundary of the service that owns the data. They use the same DB role, but run as separate containers so each kind scales, crashes and restarts on its own: `docker compose up -d --scale worker-admitcards=3`.

**Bulk handoff by reference.** 9 lakh seats or marks are not sent as 9 lakh events. One event (`allocation.published`, `scoring.marks_revised`) says "version X is ready", and consumers page through a keyset-paginated API. Results reads marks the same way, and notifications reads a revision's recipients from results. Per-entity events are kept for changes to individuals.

---

## 5. Key decisions (short decision records)

**ADR-1. One Postgres, a schema plus a login role per service.**
*Context:* "no service reads another's database", on one VM. *Decision:* each service gets its own schema and role; the role has no USAGE on other schemas. *Consequence:* isolation is enforced by Postgres and proven by a test (`tests/scaffold.test.ts`). Roles need CREATE on the database for the migrator, which does not grant reads. Splitting into separate databases later is a connection-string change.

**ADR-2. Transactional outbox for every event.**
*Context:* "state and the events it announces must never disagree, even if it crashes between the two". *Decision:* events are inserted into the service's outbox in the business transaction. A relay (`FOR UPDATE SKIP LOCKED`, safe with several replicas) publishes them. *Consequence:* at-least-once delivery, absorbed by ADR-4.

**ADR-3. Redis Streams for events, BullMQ for jobs, with no extra broker.**
*Context:* Redis is mandated; Kafka or RabbitMQ would be one more thing to run and defend. *Decision:*
- Streams give fan-out (a consumer group per service), re-claiming of stuck messages, and replay from 0 for read-model rebuilds.
- BullMQ gives priorities, retries with back-off, stalled-job recovery, rate limiting and a DLQ.
- Redis runs with AOF.

*Trade-off:* Redis is not a durable log at Kafka's level. The outbox stays the source of truth, so events can be re-published from it.

**ADR-4. Idempotent consumers: an inbox plus natural keys.**
*Decision:* the consumer's inbox row (consumer, event id) is written in the same transaction as the handler's effects. Handlers also use `ON CONFLICT` and conditional updates, so they are order-tolerant. Messages are processed up to 200 per transaction, falling back to one by one on error.

**ADR-5. Invariants as database constraints.**

| Invariant | Constraint |
|---|---|
| Fee once | UNIQUE(application, purpose, reference) |
| One open payment attempt | Partial UNIQUE index |
| Refund once | UNIQUE(attempt) |
| Seats | Pre-materialised rows with PK(run, seat) and UNIQUE(run, candidate, role) |
| Cards | UNIQUE(candidate, version) and partial UNIQUE(candidate) where valid |
| Sheets | PK(barcode) |
| Scores | PK(sheet, key version) |

*Why:* a constraint still holds when the code has a bug or a race.

**ADR-6. Allocation as a pure function plus a hash.**
No database, clock or randomness inside `allocate()`. Input is sorted, so arrival order doesn't matter. Both input and result are hashed. The whole result is written in one transaction, then `ANALYZE` runs.

**ADR-7. Admit cards in stable chunks at deterministic storage keys.**
Chunk numbers are fixed at planning time. PDFs live at `cards/<application>/v<version>.pdf`. A killed worker's chunk is re-dispatched, ready cards are skipped, and the file is overwritten rather than duplicated.

**ADR-8. A byte-offset upload protocol with per-chunk SHA-256.**
The hub resumes from the server's `receivedBytes`. Torn chunks fail the hash, and replayed chunks are no-ops.

**ADR-9. Re-scoring as a saga with recorded steps.**
1. The key version, the run and its chunks are created in one transaction.
2. Chunk status is recorded per chunk.
3. Normalisation is all-or-nothing.
4. `NotReady` steps retry with back-off and record why.
5. A sweeper re-queues anything stuck.

*Consequence:* nothing is ever half-published, and every failure has a defined next step.

**ADR-10. Exact arithmetic.**
Raw marks are stored as integer quarter-points and normalised marks as integer hundredths. The brief's worked example is a unit test.

**ADR-11. An injectable clock.**
`clock.now()` is real time plus an offset shared through Redis, set by an admin call. Domain code never calls `Date.now()`.

**ADR-12. SeaweedFS instead of MinIO.**
MinIO no longer publishes images we could pull. SeaweedFS is S3-compatible (Apache-2.0), and the code uses the standard AWS SDK, so the store is swappable.

**ADR-13. One Node image for every component.**
A single build; compose picks the role with `command`. It is simple to scale and rebuild.

**ADR-14. The results read model lives in Redis, and `results-api` can reach nothing else.**
*Context:* 20 lakh lookups in the first hour, and "results must stay up even if scoring is down". *Decision:* the builder writes each revision to a Redis hash `results:rev:<n>` (one field per roll number, with a SHA-256 of roll number + date of birth instead of the date itself), its metadata to `results:rev:<n>:meta`, and schedules it in the sorted set `results:schedule` scored by its publication minute. `results-api` is given only `REDIS_URL`. *Consequence:* lookups survive scoring, the builder and Postgres being stopped (scenario 12), and scale by adding replicas. *Trade-off:* a Redis outage stops lookups; Postgres keeps every entry, so `POST /admin/read-model/rebuild` (and a 60 s self-check) rewrites the read model.

**ADR-15. The live revision is chosen by revision number, not by time.**
*Context:* a bug we hit: choosing the revision with the latest publication time let an older revision scheduled for a later minute outrank a correction. *Decision:* the live revision is the **highest revision number whose minute has passed** on the platform clock (`liveRevision()` in `services/results/src/readmodel.ts`). `results-api` caches that answer for 250 ms using real monotonic time, so moving the platform clock back never freezes the cache. *Consequence:* a correction always wins once due, and "nobody sees it before the minute" still holds.

**ADR-16. Department notices go through a per-department outbox, signed with HMAC.**
*Context:* "we need to know at once if a selection changes, even if our server was down when it did". Departments are external HTTP servers, so a Redis stream cannot reach them, and each needs its own order and retry state. *Decision:* the revision build transaction records each department's selection and, for an affected department, inserts a notice row with a gap-free sequence number (UNIQUE(department, revision) and UNIQUE(department, seq)). A loop in the results service delivers due notices every 2 s, oldest first; a failed one blocks later ones for that department only. Each POST is signed with HMAC-SHA256 using that department's secret. Retries back off exponentially on the platform clock, up to 7 days. *Consequence:* each department is told exactly once per change, in order, and can prove the sender (scenario 14). The shape and verification steps are in [events.md](events.md#department-notices-results--department-servers).

**ADR-17. SMS first, one WhatsApp fallback.**
*Context:* SMS is cheap but limited to 100/s and drops 2% silently; WhatsApp is reliable but its receipts are late. *Decision:* a campaign creates one SMS delivery per candidate, sent by `worker-notify` behind a BullMQ global limiter of 100/s, with the delivery id as the vendor's idempotency key (`clientRef`). Receipts arrive at `POST /webhooks/:channel`. An SMS with no receipt after the timeout (10 min by default) gets exactly one WhatsApp delivery; the ledger's UNIQUE(campaign, candidate, channel) makes a second message on a channel impossible. *Consequence:* invariant 9 holds and is checked by `/admin/invariants`. *Trade-off:* 9 lakh SMS at 100/s take 2.5 h, longer than the brief's 30 minutes; meeting 30 minutes needs WhatsApp in parallel or a second SMS vendor (operations.md §5), a cost decision for the board.

---

## 6. Scenarios: what passes

`docker compose run --rm runner scenario <n> --seed <s>` runs a scenario against the running stack and then checks every invariant (see the README).

| # | Scenario | Status | Evidence |
|---|---|---|---|
| 1 | Pay; gateway timeout; duplicate and hour-late callbacks | ✅ Passes | `tests/scenario-01-payments.test.ts`. Also: no callbacks at all; a lying status query causes a double capture, refunded once; 10 simultaneous clicks open 1 attempt; forged callback rejected. |
| 2 | Allocation for 9 lakh: no overfill, accessibility met, identical re-run | ✅ Passes | 9 lakh in memory (`services/allocation/src/algorithm.test.ts`), including fairness. Live 9-lakh run through the worker in about 90–100 s, with the same hash on re-run (`tests/scenario-02-allocation.test.ts`). |
| 3 | Centre cancels; move only its candidates | ✅ Passes | `tests/scenario-03-centre-cancel.test.ts`: centre 26 (900 candidates). An **amendment run** (a copy of the published run; runs are never edited) re-seats only its candidates: same district and shift first, then same district, then preferences, with accessibility kept. Proven: nobody else moved. 884 cards reissued urgently, old QR → INVALID, each candidate notified once. |
| 4 | Admit cards; a worker killed halfway | ✅ Passes | The worker exits (code 137) mid-chunk; 2,000/2,000 cards, no gaps or duplicates, PDFs present, QR VALID. |
| 5 | Photo update jumps the bulk run | ✅ Passes | `tests/scenario-05-photo-reissue.test.ts`: the photo is uploaded mid-release; only that card is reissued (v1 → v2, photo embedded) at priority 1 while the bulk run still had 7,490 cards queued; old QR → INVALID. |
| 6 | Card downloads while generation runs | 🟡 Test being added | `GET /admit-cards/candidates/:id` shows queued + how many ahead, or ready, and stays one indexed query during generation. A test with downloads under load while a release runs is being added. |
| 7 | Upload breaks and resumes; same batch twice | ✅ Passes | Resume from the server offset, torn chunk rejected, duplicate batch, concurrent duplicate uploads, unreadable/corrupt sheets. |
| 8 | 3,000 unreadable sheets to people; when scoring must wait | 🟡 Test being added | Review queue + resolve endpoint; the readiness gate and normalisation wait for the queue, exercised by scenario 10. A test at 3,000 unreadable sheets is being added. |
| 9 | 12,000 objections paid; upheld refunded once | ✅ Passes | `tests/scenario-09-objections.test.ts`: 12,000 filed and paid through the gateway; 5,983 upheld, each refunded exactly once (cross-checked with the gateway ledger, with one decision sent twice); 6,017 rejected, never refunded. About 2 min. |
| 10 | Revised key: re-score, re-normalise, explain | ✅ Passes | 3 answers changed + 1 dropped; every sheet in the new normalisation; per-question explanation whose deltas add up. |
| 11 | Scoring worker crashes during a re-score | ✅ Passes | `tests/scenario-11-scoring-crash.test.ts`: the worker exits (137) after 3,000 of 11,250 sheets; the run completes, nothing is scored twice, every sheet is in the new normalisation. |
| 12 | Results at the minute; lookups survive scoring down | ✅ Passes | `tests/scenario-12-results.test.ts`: the readiness gate refuses a provisional key; revision N is invisible before the minute and live for everyone at it (platform clock); wrong DOB = no result; the read model is wiped, rebuilt and still answers. `results-api` has only `REDIS_URL`, so lookups cannot depend on scoring. Load test: about 4,060 lookups/s per replica, about 10,400/s with 4. |
| 13 | 9 lakh SMS, 100/s, 2% silently dropped | ✅ Passes (scaled to 3,000) | `tests/scenario-13-notifications.test.ts`: the vendor simulator enforces 100/s and drops 2% silently. 2,940 SMS delivered; the 60 silently dropped got WhatsApp after the receipt timeout. Vendor peak exactly 100/s (BullMQ global limiter). 0 duplicates per the vendors' own ledger. 9 lakh at 100/s takes 2.5 h: see operations.md. |
| 14 | Corrected revision; departments notified | ✅ Passes | `tests/scenario-14-corrected-revision.test.ts`: a deliberately wrong shift-2 normalisation is published, then corrected (revision 7 changed 26,075 results). Each department's selection is recorded per revision; affected departments get a **signed** (HMAC), **sequenced** notice from a per-department outbox. Two departments were down (503): retried with back-off on the platform clock and delivered after +1 day. Each was told exactly once, every signature verified, no sequence gaps. |
| 15 | Late, out-of-order attendance | ✅ Passes | `tests/scenario-15-attendance.test.ts`: the newest centre timestamp wins (SQL `ON CONFLICT … WHERE older`), so an older batch arriving later and a duplicate batch change nothing. An absent candidate's sheet is **flagged, not scored**, whether it arrived before or after the attendance. A wrong-shift sheet is flagged `shift_mismatch`. A later "present" record restores the sheet. Flagged sheets never appear in a later normalisation (invariant check). |
| 16 | Corrupt sheet doesn't block; someone is told | ✅ Passes | `tests/scenario-16-corrupt-sheet.test.ts`: 3 corrupt sheets in a batch are flagged, the other 97 reach scoring, and one alert per sheet goes to the controller and hub (UI Alerts panel). A poison event in the live stream is dead-lettered without blocking what follows. A **dead-letter watcher** (event streams and job queues, every 15 s) alerts the controller. |
| 17 | Event changes shape; old and new run side by side | ✅ Passes | `tests/scenario-17-event-versions.test.ts`: `scanning.sheet_received` v2 (adds `hubId`). A **legacy ingest worker still emits v1** next to the new one on the same queue. Scoring (upgraded) upcasts v1; notifications is **pinned to v1** (`EVENT_PIN`) and reads v2 in its v1 shape. Mixed traffic: every sheet scored, every alert raised, nothing dead-lettered. Rule: consumers learn a version before any producer emits it. |
| 18 | Merit list rebuilt from history | ✅ Passes | `tests/scenario-18-merit-rebuild.test.ts`: a revision's merit list is deleted from Postgres and the read model, then rebuilt from its immutable normalisation version. The rebuilt list's **SHA-256 merit hash equals the one recorded at publication**; the merit list and lookups are identical to before. |

**Tracing:** every mutating request, published event, handled event and job records a span under its trace id (`trace:<id>` in Redis; `runner trace <id>`, controller UI). One id follows a candidate from application through payment (including the asynchronous gateway confirmation, which re-joins the original trace) to allocation, and a bulk release through its plan and chunk jobs (`tests/tracing.test.ts`).

**Last full run (6 Dec, `docker compose run --rm tests`, 9-lakh local stack): 50 of 52 passed in 584 s. The two failures were found, fixed and re-run green:**
- **Scenario 11** assumed shift 2 already held more than 3,000 scanned sheets, so the armed crash would land mid-run; a fresh stack had 1,150. The test now uploads its own 4,000 shift-2 sheets first. Re-run: passes, a worker crashed mid re-score and every sheet was scored exactly once.
- **Scenario 13** exposed a real gap: a campaign skipped ranked roll numbers with no applicant record (no phone) instead of counting them. Now they count as recipients and are reported as **unreached** (`withoutContact` in the campaign reply, a warning in the log), and a campaign completes once everyone with a phone is reached. Re-run: 3,000 of 3,000 reached, 64 silently dropped SMS went to WhatsApp, 0 duplicates, the vendor's 100/s limit held.

**Invariant coverage:**
- **Invariants 1–5** are checked by every service's `/admin/invariants` endpoint and by the runner.
- **Invariant 8** is checked for admit cards.
- **Invariants 6 and 7** are checked by results' `/admin/invariants` (gate passed, numbered revisions with reasons, read model complete).
- **Invariant 10** is enforced for result lookups (roll number + date of birth; no personal data in responses) and for the QR check (masked name).
- **Invariant 9** is checked by notifications' `/admin/invariants` (reached on at least one channel; never twice on one channel).
- **Property tests (random action sequences):**
  - `services/allocation/src/allocation.property.test.ts`: invariants 2–3 over 150 random sequences of apply / open centre / cancel centre / allocate. A mutation check showed it catches a planted "seat used twice" bug and shrinks it to a minimal case.
  - `tests/property-04-uploads.test.ts`: invariant 4 against the live system, over random sequences of uploads, broken + resumed uploads and simultaneous duplicates.
  - Run both with `runner property`.

---

## 7. Designed but not built

Results, notifications, department delivery, the web UI and the deployment were designed here first and are now built (§4, §6). What remains:

- **Scenario 6 and scenario 8 at full size:** the behaviour exists; the load tests (downloads during generation; 3,000 unreadable sheets) are being added.
- **Closing the application window:** applicants who arrive after allocation are not rejected or seated in a later run.
- **A login per department:** one shared demo login sees the live merit list; each department's own selections are stored and served (`GET /departments/:id/selections`) but have no screen of their own.
- **Production hardening:** database backups, a CDN with signed URLs for admit cards, several VMs and managed Postgres/Redis (see operations.md §6 and §10).
- **An OpenAPI lint:** `docs/openapi.yaml` is checked as valid YAML, not against a linter.

---

## 8. Known bugs and limitations

**Exposure on the live URL**
- Only the web UI, the gateway's role-checked `/api/gw/*` and the result lookups `/api/results/*` are public. Every other `/api/*` path (raw service and simulator APIs, seeding, fault switches) needs the operator login (Caddy basic auth), which reviewers get to run their own scenarios.
- The gateway's rate limits are in memory per replica (20 requests/s and 10 logins/minute per IP). With several gateway replicas they would need to move to Redis.

**How the demo and simulators behave**
- **Sheet "images" are a stand-in.** Each is a small file containing what an OMR machine would read. Real image recognition is out of scope.
- **Seeded applicants bypass payments** (they count as paid through an offline import).
- **Simulator state isn't fully durable.** The gateway simulator keeps in-flight captures in memory timers, so a simulator restart can lose a pending capture (much like a real outage); its other state is in Redis. The SMS/WhatsApp vendor and department simulators keep their received-message ledgers in memory, so a restart clears what they report having received (the platform's own ledgers are in Postgres).

**Repeatability**
- **Same seed, same stack:** re-running a scenario with the same seed on a stack that already holds that seed's data can collide (for example, a "duplicate batch"). Use a fresh stack (`docker compose down -v`) or a new seed.

**Behaviour to know about**
- **Extra normalisation versions:** every key publication normalises once it can, which creates more versions than strictly needed. This is correct, but it adds storage.
- **The allocation invariant check** reads up to 9 lakh rows per call (about 1–6 s).
- **`services/hello`** is scaffold code, still present.

**Bugs found while building, and fixed (details in STATUS.md)**
- The event consumer committed every event separately, about 110/s: now batched.
- **The live result revision was chosen by the latest publication time**, so an older revision scheduled for a later minute could outrank a correction. It is now the highest revision *number* whose minute has passed.
- **`results-api` cached the live revision using the platform clock.** After the clock was moved back (as tests and operators do), the cache never refreshed. It now uses real monotonic time for the cache and the platform clock only for the decision.
- **Payment confirmations broke the trace.** The asynchronous callback or reconciler started a new trace. The attempt now stores the original trace id, and its confirmation re-joins that trace.
- A 10,000-sheet batch declaration exceeded the 1 MB request limit.
- Stale statistics after a 9-lakh insert made invariant queries take minutes.
- A scenario test wasn't repeatable.
- **A roll number with sheets in two shifts** was scored by its latest sheet. Found when test data overlapped; such a sheet is now flagged `shift_mismatch` (scenario 15).

---

## 9. Where we used AI, and how we checked it

We used Claude (Anthropic) as a pair programmer throughout: drafting the design, writing code, tests and these documents.

How we kept control:
- **Approval gate.** Every step was proposed with what it would change and why, and built only after the owner agreed. Architecture changes (such as SeaweedFS for MinIO) were logged as decisions.
- **Tests before claims.** Every scenario has an automated failure test run against the real compose stack. Nothing is marked as passing here without a run behind it. Two failures found by the full suite were investigated and fixed rather than skipped.
- **Measured, not assumed.** Throughput numbers in operations.md come from runs on the development machine. Several design changes came straight from those measurements: batched consumers, a bigger JSON limit, parallel image writes, `ANALYZE` after bulk loads.
- **A code knowledge graph** (graphify) was regenerated after every change and consulted before reading code, to trace impact across services.
- **Line-by-line ownership.** [STATUS.md](STATUS.md) records, step by step, what each file does and how to demo it, so every line can be explained and changed live.
