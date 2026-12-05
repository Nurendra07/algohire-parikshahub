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

**Deliberately not built yet:**
- department delivery;
- the web UI and role logins.

They are designed below (§7), but a working core with honest tests is worth more than a broad surface that doesn't hold under failure.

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
| Chairman: "never wrong" vs "on the minute" *(designed, not built)* | Correctness wins: the minute is confirmed only after the readiness gate passes. |

The full list of assumptions (A1–A6) is in [business-logic.md](business-logic.md#assumptions-not-confirmed-by-algohire-the-brief-leaves-them-open). We did not email the board; every decision is written down instead.

---

## 4. Architecture

```mermaid
flowchart LR
  subgraph ext[External, simulated]
    GW[Payment gateway sim]
    HUB[Scan hub sim]
  end
  subgraph svc[Services: own schema + own DB role]
    APP[applications]
    PAY[payments]
    ALL[allocation]
    ADM[admitcards]
    SCN[scanning]
    SCO[scoring]
  end
  subgraph wrk[Workers: BullMQ]
    WA[worker-allocation]
    WC[worker-admitcards]
    WI[worker-ingest]
    WS[worker-scoring]
  end
  subgraph infra[Infrastructure]
    PG[(Postgres<br/>schema per service)]
    RS[(Redis<br/>Streams + BullMQ, AOF)]
    S3[(SeaweedFS<br/>S3: PDFs, sheet images)]
  end
  GW -- signed callback --> PAY
  PAY -- order / status / refund --> GW
  HUB -- chunked upload --> SCN
  APP -- applications.submitted --> PAY
  PAY -- payments.succeeded --> APP
  APP -- applications.confirmed --> ALL
  ALL -- allocation.published --> ADM
  SCN -- scanning.sheet_received --> SCO
  ALL -. queue allocation .-> WA
  ADM -. queue admitcards .-> WC
  SCN -. queue ingest .-> WI
  SCO -. queue scoring .-> WS
  WC -- paged API --> ALL
  WC -- lookup API --> APP
  WC --> S3
  WI --> S3
```

Every arrow labelled with an event goes **outbox → relay → Redis stream → consumer group (inbox)**. Dotted arrows are BullMQ jobs.

### Service and worker boundaries, and why

| Service | Owns | Why separate |
|---|---|---|
| applications | Applicant profile, fee status | Identity and eligibility change for different reasons than money or seats. |
| payments | Charges, attempts, refunds (exam fee and objection fees) | **All money in one place**, so invariant 1 is enforced by one set of constraints. Objection fees reuse it. |
| allocation | Centres, seat rows, candidate copy, runs, assignments | Capacity and determinism are its own invariants; it is a heavy batch job. |
| admitcards | Card versions, release runs, PDFs, QR verification | Generation peaks (9 lakh cards) and download peaks need to scale apart from allocation. |
| scanning | Uploads, parts, sheets, conflicts | Faces unreliable networks: a byte-level protocol unrelated to scoring. |
| scoring | Key versions, scores, review queue, normalisation versions, marks | Versioned data and the re-score saga; results will read its marks by reference. |

**Workers** sit inside the boundary of the service that owns the data. They use the same DB role, but run as separate containers so each kind scales, crashes and restarts on its own: `docker compose up -d --scale worker-admitcards=3`.

**Bulk handoff by reference.** 9 lakh seats or marks are not sent as 9 lakh events. One event (`allocation.published`, `scoring.marks_revised`) says "version X is ready", and consumers page through a keyset-paginated API. Per-entity events are kept for changes to individuals.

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
| 6 | Card downloads while generation runs | 🟡 Partly | `GET /admit-cards/candidates/:id` shows queued + how many ahead, or ready. No load test yet. |
| 7 | Upload breaks and resumes; same batch twice | ✅ Passes | Resume from the server offset, torn chunk rejected, duplicate batch, concurrent duplicate uploads, unreadable/corrupt sheets. |
| 8 | 3,000 unreadable sheets to people; when scoring must wait | 🟡 Partly | Review queue + resolve endpoint, and the "normalisation waits per shift" rule is enforced and exercised by scenario 10. Not tested at 3,000. |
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

- **Results** (scenarios 12, 14, 18):
  - a `results` service consumes `scoring.marks_revised`, builds merit and revision N from the marks by reference, and writes a read model (Redis hash plus a Postgres table) **hidden until the announced minute**, compared against `clock.now()`;
  - lookups are served only from the read model, so scoring can be down;
  - a correction is a new numbered revision with a reason, visible to the candidate and the affected departments.
- **Notifications** (scenarios 9 and 13): a BullMQ queue with a 100/s rate limiter for the SMS vendor; a ledger UNIQUE(candidate, channel, message) so nothing is sent twice per channel; a WhatsApp fallback for anyone with no delivery receipt within the timeout.
- **Departments:** signed (HMAC), sequenced, retried for up to 7 days (see events.md).
- **Web UI and gateway: built.** React + Vite served by `services/gateway`, with one login per role (candidate: roll number + date of birth; controller, reviewer, hub, department: demo accounts). Sessions are HMAC-signed HttpOnly cookies. The role is checked on every route, and a candidate's identity comes from the session, never from the request (invariant 10).

---

## 8. Known bugs and limitations

**Not built yet**
- The service APIs behind Caddy are protected by operator basic auth on `/admin/*` only. People use the web UI through the gateway's role-checked API. Candidate-facing service routes (e.g. `/api/admitcards/admit-cards/candidates/:id`) are also exposed behind Caddy without a session check; a production setup would route the public only through the gateway.
- A small load test of result lookups (results aren't built).

**How the demo and simulators behave**
- **Sheet "images" are a stand-in.** Each is a small file containing what an OMR machine would read. Real image recognition is out of scope.
- **Seeded applicants bypass payments** (they count as paid through an offline import).
- **Simulator state isn't fully durable.** The gateway simulator keeps in-flight captures in memory timers, so a simulator restart can lose a pending capture (much like a real outage); its other state is in Redis.

**Repeatability**
- **Same seed, same stack:** re-running a scenario with the same seed on a stack that already holds that seed's data can collide (for example, a "duplicate batch"). Use a fresh stack (`docker compose down -v`) or a new seed.

**Behaviour to know about**
- **Extra normalisation versions:** every key publication normalises once it can, which creates more versions than strictly needed. This is correct, but it adds storage.
- **The allocation invariant check** reads up to 9 lakh rows per call (about 1–6 s).
- **`services/hello`** is scaffold code, still present.
- **A roll number with sheets in two shifts is not flagged yet.** Scoring follows that candidate's latest sheet. Found when test data overlapped; the check belongs with attendance (scenario 15).

**Bugs found while building, and fixed (details in STATUS.md)**
- The event consumer committed every event separately, about 110/s: now batched.
- **The live result revision was chosen by the latest publication time**, so an older revision scheduled for a later minute could outrank a correction. It is now the highest revision *number* whose minute has passed.
- **`results-api` cached the live revision using the platform clock.** After the clock was moved back (as tests and operators do), the cache never refreshed. It now uses real monotonic time for the cache and the platform clock only for the decision.
- **Payment confirmations broke the trace.** The asynchronous callback or reconciler started a new trace. The attempt now stores the original trace id, and its confirmation re-joins that trace.
- A 10,000-sheet batch declaration exceeded the 1 MB request limit.
- Stale statistics after a 9-lakh insert made invariant queries take minutes.
- A scenario test wasn't repeatable.

---

## 9. Where we used AI, and how we checked it

We used Claude (Anthropic) as a pair programmer throughout: drafting the design, writing code, tests and these documents.

How we kept control:
- **Approval gate.** Every step was proposed with what it would change and why, and built only after the owner agreed. Architecture changes (such as SeaweedFS for MinIO) were logged as decisions.
- **Tests before claims.** Every scenario has an automated failure test run against the real compose stack. Nothing is marked as passing here without a run behind it. Two failures found by the full suite were investigated and fixed rather than skipped.
- **Measured, not assumed.** Throughput numbers in operations.md come from runs on the development machine. Several design changes came straight from those measurements: batched consumers, a bigger JSON limit, parallel image writes, `ANALYZE` after bulk loads.
- **A code knowledge graph** (graphify) was regenerated after every change and consulted before reading code, to trace impact across services.
- **Line-by-line ownership.** [STATUS.md](STATUS.md) records, step by step, what each file does and how to demo it, so every line can be explained and changed live.
