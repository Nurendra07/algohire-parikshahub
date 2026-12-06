# Events and queues

ParikshaHub uses two kinds of messaging, both on Redis:

| | **Events** (Redis Streams) | **Jobs** (BullMQ queues) |
|---|---|---|
| What for | Facts a service announces: "this happened" | Work to be done: "do this" |
| Who receives | Every interested service (fan-out, one consumer group per service) | One worker per job |
| Written by | The transactional outbox of the producing service | The service or worker that needs the work done |
| Delivery | At least once; consumers de-duplicate | At least once; jobs are idempotent |

The source of truth for every event schema is [`packages/shared/src/catalog.ts`](../packages/shared/src/catalog.ts) (zod). This page mirrors it.

## The envelope (every event)

```json
{
  "id": "6f1c…",                   // unique; consumers de-duplicate on it
  "type": "payments.succeeded",
  "version": 1,                     // schema version of the payload
  "producer": "payments",
  "occurredAt": "2026-12-05T13:40:02.115Z",  // platform clock (injectable)
  "traceId": "a415…",               // follows the flow across services
  "causationId": null,
  "aggregateId": "<application id>",
  "payload": { … }
}
```

## How delivery works

**Producing**
1. The service writes its state change and the event into its own `outbox` table, **in one transaction**.
2. A relay in every replica claims unpublished rows (`FOR UPDATE SKIP LOCKED`), `XADD`s them to the stream `ev:<producer>`, and marks them published.

If the process dies between the `XADD` and the commit, the event is published again on the next pass. Delivery is at least once.

**Consuming** (consumer group = the consuming service's name)
- **Duplicates:** the event id is inserted into the consumer's `inbox` table in the **same transaction** as the handler's writes. A redelivered event finds the row and is skipped.
- **Crash mid-handler:** the message isn't acknowledged. Messages idle for more than 30 s are re-claimed (`XPENDING` + `XCLAIM`) by any replica.
- **Poison messages:** after 5 deliveries a message is copied to `dlq:<group>` and acknowledged, so it can't block the messages behind it.
- **Throughput:** up to 200 messages are handled per transaction. If the batch fails, they are retried one at a time, so one bad event can't hold up the others. This raised throughput from about 110 to about 1,000 events/s locally.
- **Older and newer versions:** an older payload is upcast step by step to the latest shape. A newer payload is validated against the latest known schema: additive changes pass (unknown keys are ignored), breaking changes go to the DLQ. See `packages/shared/src/events.ts`; its tests are in `events.test.ts`.
- **Order:** not guaranteed across replicas. Handlers are written to be order-tolerant: conditional updates such as `fee_status = 'due' → 'paid'`, and `ON CONFLICT DO NOTHING` on natural keys.

## Event versions in practice (scenario 17)
- **Additive change** (new optional field): safe in any order. Old readers ignore the field (zod drops unknown keys).
- **Breaking change**: publish a new version with an `upcast` from the old one. **Consumers first** (they learn v2 and keep reading v1 through the upcaster), **producers second**. During rollout both versions flow.
- A consumer can be held on an older shape with `EVENT_PIN=type@version`. That's how the live test runs a not-yet-upgraded consumer.

## Event catalogue

| Event (v) | Producer | Consumers | Payload | Notes |
|---|---|---|---|---|
| `applications.submitted` (1) | applications | payments | `applicationId, applicationNo, feeAmountPaise (0 = waived), appliedAt` | Payments opens the fee charge. |
| `applications.photo_updated` (1) | applications | admitcards | `applicationId, photoKey` | A generated card is reissued at urgent priority (priority 1 against bulk 10). |
| `applications.confirmed` (1) | applications | allocation | `applicationId, applicationNo, appliedAt, dob, districtPrefs[3], needsGroundFloor, needsScribe, feeStatus` | Fee paid or waived. A scribe implies a ground-floor seat. |
| `payments.succeeded` (1) | payments | applications (exam fee), scoring (objection fee) | `chargeId, applicationId, purpose (exam_fee \| objection), reference, amountPaise, attemptId, gatewayTxnId` | Emitted **exactly once per charge**: only the transition `due → paid` emits it. |
| `payments.refund_requested` (1) | payments | payments | `refundId, chargeId, attemptId, gatewayTxnId, amountPaise, reason (duplicate_capture \| objection_upheld)` | At most one per captured attempt (UNIQUE). The handler calls the gateway refund, which is idempotent on `refundId`. |
| `payments.refunded` (1) | payments | *(none: recorded for audit and tracing)* | `refundId, chargeId, applicationId, purpose, reference, amountPaise, reason` | |
| `allocation.published` (1) | allocation | admitcards | `runId, resultHash, allocated, unallocated` | 9 lakh seats are handed over **by reference**: consumers page through `GET /allocation/runs/:id/assignments`. |
| `allocation.seat_changed` (1) | allocation (worker, amendment run) | admitcards (urgent reissue), notifications (one SMS per move) | `runId, amendsRunId, applicationId, applicationNo, centreId, centreName, district, shift, seatNo, fromCentreId, reason` | One per moved candidate when a centre cancels. |
| `admitcards.run_completed` (1) | admitcards (worker) | *(none: audit and tracing)* | `cardRunId, allocationRunId, total, durationMs` | Emitted once, when no card of the run is still queued. |
| `admitcards.invalidated` (1) | admitcards (worker; reissue on photo change or seat move) | *(none)* | `cardId, applicationId, version, reason` | Invariant 8: the replaced card is invalid everywhere, including its QR check. |
| `scanning.sheet_received` (**2**, and 1) | scanning (ingest worker: v2; `worker-ingest-legacy`: v1) | scoring (upgraded; upcasts v1 → hubId 'unknown'), notifications (**pinned to v1**: corrupt-sheet alerts) | v1: `sheetId, applicationNo, shift, status (read \| needs_review \| corrupt), marks, unreadable[], imageKey, sha256, uploadId`; **v2 adds `hubId`** | Emitted **only the first time** a barcode is stored. Re-uploads never re-announce it. Scenario 17: both versions live at once. |
| `scoring.key_published` (1) | scoring | *(none: audit and tracing)* | `shift, version, status (provisional \| final), reason` | |
| `scoring.marks_revised` (1) | scoring (worker) | *(results reads marks by reference when an operator publishes)* | `normVersion, keyVersions{shift: version}, allKeysFinal, sheets, reason` | Marks are read by reference from `GET /marks?normVersion=`. |
| `scoring.objection_raised` (1) | scoring | payments | `objectionId, applicationId, applicationNo, shift, question, amountPaise` | Payments opens a Rs 100 charge with reference = objection id. |
| `scoring.objection_upheld` (1) | scoring | payments | `objectionId, applicationId, shift, question` | Emitted once per objection (conditional `filed → upheld`). Payments refunds the captured fee once (refunds UNIQUE per attempt). |
| `results.revision_ready` (1) | results | *(none: department notices are written in the build transaction itself (below); a notification campaign is started by an operator and reads recipients by reference)* | `revision, normVersion, publishAt, reason, entries, changedFromPrevious` | A numbered revision is built; it becomes visible at `publishAt` (platform clock). |
| `hello.pinged` (1) | hello | hello | `pingId, message` | Scaffold only; still present, used by nothing. |

## Job queues (BullMQ)

**Defaults for every queue** (`packages/shared/src/queue.ts`):
- 5 attempts with exponential back-off from 1 s.
- After the last failure, the job is copied to `<queue>-dlq` and never silently lost.
- The trace id travels inside the job data.
- A job whose worker dies (its lock expires) is **stalled** and handed out again, up to 5 times.

| Queue | Jobs | Producer | Worker (container) | Priority | Retries | Idempotency |
|---|---|---|---|---|---|---|
| `notify-sms`, `notify-whatsapp` | `send {deliveryId}` | notifications service | `worker-notify` | n/a | 10 | **Global rate limiter**: SMS 100/s, WhatsApp 400/s. Delivery UNIQUE(campaign, candidate, channel); delivery id = vendor clientRef (vendor de-duplicates). A 429 is retried, never duplicated. |
| `allocation` | `run {runId}` | allocation service | `worker-allocation` | n/a | 3 | Job id = run id. The whole result is written in one transaction; a completed run is skipped. |
| `admitcards` | `plan {cardRunId}`, `chunk {cardRunId, chunkNo}` | admitcards service (plan), the worker (chunks) | `worker-admitcards` | plan 5, bulk chunk 10, reissue 1 | default | Stable job ids. Cards UNIQUE(application, version); one valid card per candidate. PDFs at deterministic keys. A 30 s sweeper re-queues chunks still holding queued cards. |
| `ingest` | `ingest {uploadId}` | scanning service (on the last byte) | `worker-ingest` | n/a | default | Job id = upload id. Sheet barcode is a primary key; images at `sheets/<barcode>/<sha256>`. A 30 s sweeper picks up uploads left `received`. |
| `results` | `build {revision}` | results service | inside the results service | n/a | 5 | Job id = revision. Entries + ready + event in one transaction; the read model is written, then scheduled; a 60 s check re-queues stuck builds and rewrites missing read models. |
| `scoring` | `chunk {runId, chunkNo}`, `normalise {runId?, reason}` | scoring service, the worker | `worker-scoring` | n/a | 8 (exp. from 2 s) | Scores PK(sheet, key version); chunk status recorded. Normalisation writes a version plus all marks in one transaction. `NotReady` is retried and the reason saved on the run. A 30 s sweeper re-queues open runs. |

**Back-pressure:** queues absorb bursts; workers pull at their own concurrency, so a slow downstream makes work wait in Redis (persisted with AOF) instead of flooding it. The SMS vendor's 100/s limit is a BullMQ global rate limiter on `notify-sms`: work beyond it waits in Redis.

## Department notices (results → department servers)

Built for scenario 14 (`services/results/src/departments.ts`). These are not Redis events: departments are external HTTP servers, so the results service keeps **an outbox per department** (table `results.dept_notifications`) and delivers it by signed webhook.

**When a notice is created.** Inside the transaction that builds revision N, every department's selection is recorded (departments fill their posts from the merit list in department order). A department whose selection differs from the previous ready revision (anyone added, removed or re-ranked), or every department for the first revision, gets one notice row with the next **gap-free sequence number** for that department. Constraints: UNIQUE(department, revision) and UNIQUE(department, seq).

**The request.**

```http
POST <department webhook>            (simulator: http://sim-department:4000/hooks/<departmentId>)
content-type: application/json
x-parikshahub-signature: sha256=<hex HMAC-SHA256 of the raw body, keyed with the department's secret>
x-parikshahub-delivery: <notice id, uuid; the same on every retry>
x-parikshahub-seq: <n>
```

```json
{
  "department": { "id": 2, "name": "Police Department", "posts": 20 },
  "revision": 7,
  "previousRevision": 6,
  "reason": "Shift 2 normalisation corrected",
  "publishAt": "2026-12-06T10:00:00.000Z",
  "seq": 3,
  "selected": [ { "applicationNo": 123456, "rank": 21 } ],
  "changes": { "added": [123456], "removed": [654321], "reranked": [111222] }
}
```

- `selected` is the department's **whole** selection in this revision (rank order), so a department that missed nothing can simply replace its list; `changes` lists roll numbers against `previousRevision` (`null` for the first).
- No personal details: roll numbers and ranks only (invariant 10).
- **Versioning.** This body is version 1 of the notice and carries no version field. Changes follow the same rule as events: additive fields only (departments must ignore unknown keys); a breaking change would add a `schemaVersion` field and be announced to departments before it is sent.

**How a department verifies it** (exactly what `simulators/department/src/index.ts` does):
1. Read the **raw** body bytes, before any JSON parsing.
2. Compute `sha256=` + hex HMAC-SHA256(raw body, its secret) and compare it with `x-parikshahub-signature` in **constant time**. Mismatch → `401`, and the notice is not trusted.
3. If `x-parikshahub-delivery` was already processed, answer `2xx` and do nothing (a retry after a lost response).
4. Track `x-parikshahub-seq`: notices arrive in order, so a gap means something is missing. The simulator reports gaps in `GET /admin/received`.
5. Answer `2xx` only after storing it. Anything else (timeout, `5xx`, `401`) counts as not delivered.

**Delivery and retries.** A loop in the results service runs every 2 s and sends due notices oldest sequence first. A department's seq N+1 is never sent while its seq N is pending; one department being down never delays another. On failure: back-off `30 s × 2^attempts`, capped at 6 h, timed on the **platform clock**, retried for up to **7 days**, then marked `gave_up`. Status per department: `GET /admin/departments` and `GET /admin/departments/:id/notifications` on the results service.

**Secrets.** Each department's secret is `HMAC-SHA256(DEPT_SECRET_SEED, "dept-<id>")`, held in the departments table (never returned by the API) and shared with the department out of band. The payment gateway's webhook to payments uses the same HMAC scheme in the other direction (`services/payments/src/gateway.ts`).

## Vendor delivery receipts (SMS/WhatsApp vendor → notifications)

`worker-notify` sends each delivery to the vendor (`POST /sms/send` or `/whatsapp/send` with `{to, text, clientRef, callbackUrl}`), where `clientRef` is the delivery id: the vendor de-duplicates on it, so a retried send is never delivered twice. The vendor later calls back:

```http
POST /webhooks/:channel              (channel = sms | whatsapp; notifications service)
content-type: application/json

{ "clientRef": "<delivery id, uuid>", "status": "delivered" }
```

- The receipt moves that delivery from `queued`/`sent` to `delivered` with a conditional update, so a late, duplicated or out-of-order receipt changes nothing the second time. Always answers `{ "ok": true }`.
- No receipt within the campaign's timeout (default 10 min) → one WhatsApp delivery for that candidate (UNIQUE(campaign, candidate, channel)).
- The receipt endpoint is not signed (the simulated vendor does not sign); a real vendor's signature check would sit here, and on the live URL the route is behind the operator login.
