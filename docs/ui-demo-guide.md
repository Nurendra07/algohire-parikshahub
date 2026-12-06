# UI test and demo guide

The brief judges **the core, not the screens**, and the video must be *"not a tour of screens"*. The UI's job is to make the core **visible**: the guarantees holding, recovery from a crash, results at the minute, corrections. This guide covers three things:

1. **Preparing** a stack for a demo.
2. **Testing each requirement in the UI** (what to click, what you must see).
3. **The 3-minute video**: what to show, in what order.

Web UI: **http://localhost:8000**, or the live URL. Logins:

| Role | Login |
|---|---|
| Candidate | Roll number + date of birth, printed by `docker compose run --rm runner candidates` |
| Controller | `controller` / `controller-demo` |
| Reviewer | `reviewer` / `reviewer-demo` |
| Hub | `hub` / `hub-demo` |
| Department | `department` / `department-demo` |

---

## 1. Prepare (about 20 minutes before; once)

```bash
docker compose up -d --build                  # everything, plus demo data
docker compose logs -f demo-seed              # wait for "demo data ready" (9 lakh: ~20 min)
docker compose run --rm runner invariants     # all PASS
docker compose run --rm runner scenario 12    # publishes a result revision (so candidates have results)
docker compose run --rm runner candidates     # note 2 candidate logins
```

Then, as **Controller**:
- **A · Right now:** every guarantee says **HOLDS**. In Alerts, press **Acknowledge all**, so the demo starts clean.
- **3. Answer keys:** every shift shows **final**. If not, press **Make final**.

As **Reviewer**, the review queue should show **0**. If not, resolve the sheets.

---

## 2. Test each requirement in the UI

Each row is something the brief asks for. "Must see" is the pass condition.

### Seats and admit cards

| Requirement (brief) | Role → where | Do this | Must see |
|---|---|---|---|
| **A new applicant, end to end** | Landing page → **Apply as a new candidate**; Controller → **1. Seat allocation** and **2. Admit cards** | Apply and pay (note the roll number). As Controller: **Publish a new allocation (seats new applicants)**, wait for it to complete; then **Release this candidate's card** (the roll number is pre-filled in the same tab). Log in as the new candidate | Before the allocation, the release is refused: "no seat in the published allocation yet". After it, the candidate's page shows seat and admit card **ready**, PDF and QR **VALID**. Every guarantee still **HOLDS**. |
| **Inv. 2, 3 / sc. 2:** no centre overfilled; a re-run gives the same result | Controller → **1. Seat allocation** | **Re-run to prove it is deterministic**; wait about 2 min (9 lakh); press Refresh | The new run's **Result hash equals** the earlier completed run's hash. The guarantee "No centre or shift is overfilled…" says **HOLDS**. |
| **Sc. 3:** a centre cancels; only its candidates move | Controller → **1. Seat allocation** | Enter a centre id (e.g. 12) → **Cancel this centre** | A new run that is **published (current)**, marked "centre 12 cancelled". Allocation guarantees **HOLD**. |
| **Sc. 4:** admit cards survive a killed worker | Controller → **2. Admit cards** | **Arm the crash** (300) → **Release** 3000 | The release goes generating → **completed**, with every card it planned (the **Cards** column; it can be fewer than requested if the release starts near the end of the list or some candidates already have cards). The "admit cards" guarantee **HOLDS** (no gaps, no duplicates). |
| **Real release** (after seat allocation) | Controller → **2. Admit cards** | **Release all seated candidates** → confirm | One release for every seated candidate (those who already hold a valid card are skipped); it goes generating → **completed**. Candidates see "being generated (N ahead of you)", then "ready". With 1 lakh candidates and 3 workers: about 8 min. |
| **Inv. 8 / sc. 5:** a replaced card is invalid everywhere | Candidate → **Admit card** | **QR check** before and after a reissue (centre cancelled, or new photo) | The old card's QR check says **INVALID** with the reason; the new card says **VALID**, version +1. |

### Scanning and scoring

| Requirement (brief) | Role → where | Do this | Must see |
|---|---|---|---|
| **Sc. 7:** an upload breaks halfway and resumes | Hub → **Upload a batch** | Sheets `500`, First roll no. `2700000`, Drop connection after bytes `20000` → **Upload** → **Resume upload …** | First **interrupted** (sent 20480/…, `tornChunkRejected: true`); then **completed** with `resumedFrom: 20480`. In Recent uploads: **ingested**, new 500. |
| **Sc. 7:** the same batch uploaded twice | Hub | Press **Upload** again with the *same* seed and first roll number (no drop) | `duplicate_batch`. Nothing is sent and no sheet is recorded twice. |
| **Sc. 8:** unreadable sheets go to people | Hub → Reviewer | Upload with Unreadable share `0.05` → Reviewer → **Resolve** each | The sheets appear in the review queue; after Resolve the queue goes to **0**. |
| **Sc. 16:** a corrupt sheet, and someone is told | Controller / Hub → **Alerts** | Run `docker compose run --rm runner scenario 16` | Alerts: *"Sheet SH-… could not be read … please rescan it"*, plus a critical dead-letter alert. |

### Keys, objections and results

| Requirement (brief) | Role → where | Do this | Must see |
|---|---|---|---|
| **Sc. 9:** objections refunded once | Candidate → **Object to an answer** → Reviewer → **Uphold** | Candidate files Q 7 and pays → Reviewer **Uphold** (press it twice) | Candidate: one objection fee charge, **1 refund**, never 2. Payments guarantee **HOLDS**. |
| **Sc. 10:** a revised key; why marks changed | Candidate → **Your marks and why they changed** | Run `runner scenario 10` (revises a key) then log in as a candidate | A new key version row, and per question: "Q99 was dropped: everyone gets the mark…". |
| **Inv. 6 / sc. 12:** results only from final keys, live at the minute for everyone | Controller → **4. Results** + **Platform clock** | **Publish** (goes live in `10` min) → status **scheduled** → **Jump to** that minute → **Back to real time** | Before the jump: **scheduled**, and candidates still see the previous result. After: **live** for everyone at once. |
| **Inv. 5 / sc. 8:** late or reviewed sheets only reach a result through a new normalisation | Hub → upload; Reviewer → resolve; Controller → **Normalisation** | Upload sheets after the keys are final → **Publish** → refused ("N scorable sheet(s) not in this normalisation") → **Recompute normalisation** → **Publish** | The card shows **not ready** with the reason, then a new version **ready to publish** with its candidate count; the next revision ranks everyone. |
| **Inv. 7 / sc. 14:** a correction is a new numbered revision with a reason | Controller → **4. Results**; Candidate → **Result** | Run `runner scenario 14` | A new revision **live** ("Correction: shift 2 …"), the earlier one **superseded**, "Changed vs previous" > 0. The candidate sees "Changed since revision N". |
| **Inv. 10:** no one sees another candidate's details | Candidate | Log in as candidate A; (developer tools) call `/api/gw/ctl/overview` | **403**. The page shows only A's data; the QR check shows a **masked name**. |

### Departments and tracing

| Requirement (brief) | Role → where | Do this | Must see |
|---|---|---|---|
| **Departments:** the selection list | Department → **Merit list** | Open after a correction | Ranks with a **Previous rank** column showing who moved. |
| **Tracing:** one id across services | Controller → **Trace** | Send a request with a trace id (below), paste it, **Show** | HTTP → event published → event handled, across applications, payments and allocation, in time order. |

To make a trace for the Trace box:

```bash
curl -X POST localhost:3101/applications -H "content-type: application/json" -H "x-trace-id: demo-trace-1" \
  -d '{"name":"Demo Candidate","dob":"2000-01-01","email":"demo@example.test","phone":"9876543210","category":"GEN","districtPrefs":[1,2,3]}'
# then pay with the returned applicationId, using the same x-trace-id:
curl -X POST localhost:3102/payments -H "content-type: application/json" -H "x-trace-id: demo-trace-1" -d '{"applicationId":"<id>"}'
```

### Scenarios best shown with the runner (their faults have no button)
Run these in a terminal, then show the effect in the UI:

| Scenario | Command | Show in the UI |
|---|---|---|
| 1. Payments | `runner scenario 1` | Controller: payments guarantee **HOLDS** |
| 11. Scoring crash | `runner scenario 11` | Key version +1, a new normalisation |
| 13. SMS 100/s with 2% lost | `runner scenario 13` | Notifications guarantee **HOLDS** |
| 15. Attendance | `runner scenario 15` | (API only) |
| 17. Event versions | `runner scenario 17` | Alerts raised from both versions |
| 18. Merit rebuild | `runner scenario 18` | Merit list unchanged after the rebuild |

---

## 3. The 3-minute video (recorded on the live URL)

The brief asks for exactly three things, and "not a tour of screens": **the architecture**, **one candidate from application to published result through the events and queues**, and **scenario 4 or 11 run live with a worker killed and the invariants holding**. The plan below spends about half the time on the architecture and the problem it solves, and half on the live system.

### Before recording (about 10 minutes, once)
1. On the VPS: give the admit-card workers company, so one can die while others carry on:
   ```bash
   ph compose up -d --scale worker-admitcards=3
   ```
2. Make one candidate's trace to show: on the live landing page, use **Apply as a new candidate** (made-up name and phone), then **Submit and pay ₹500**. You land on your new candidate page, which shows the application's trace id (`apply-…`). Note it down, then log out.
3. Open these tabs:
   - the live landing page;
   - `docs/solution.md` §4 on GitHub, scrolled to the system diagram;
   - a second live tab logged in as **Controller**.
4. On the Controller: acknowledge any alerts, and make sure the platform clock is on real time.
5. Do one dry run against a stopwatch.

### The script (what to show, what to say)

| Time | Show | Say (about) |
|---|---|---|
| **0:00–0:20** The problem | Landing page: the headline, the live numbers, the nine bubbles | "A state recruitment exam: up to nine lakh people apply, pay, get seats and admit cards, sit the exam on OMR sheets and get ranked results that departments hire from. The hard part isn't the screens; it's that nothing may be charged twice, seated twice, lost, or changed without a reason, while workers crash and messages arrive twice or late." |
| **0:20–1:30** Architecture | solution.md §4: the system diagram, then the reliability diagram | "Nine services, each owning its own Postgres schema and DB user; no service reads another's tables. Every state change writes its event in the same transaction, to an outbox. A relay publishes it to Redis Streams; each consumer de-duplicates with an inbox and natural unique keys, so duplicates and out-of-order messages are harmless. A consumer that crashes leaves the message pending; it's re-claimed, and after repeated failure it goes to a dead-letter stream that raises an alert. Bulk work runs in BullMQ workers: priorities, retries with backoff, a dead-letter queue, a rate limit. The key invariants are database constraints: one fee per applicant, pre-made seat rows unique by seat and by candidate, a score unique per sheet and key version. Departments get signed, numbered notices with retries; result lookups come from a Redis read model, measured at about 10,000 a second." |
| **1:30–2:15** One candidate through the system | Controller → **Trace** → the `apply-…` id from step 2 → Show. Then a demo candidate from the landing page: the bubble row, admit card + **QR check VALID**, rank, **why marks changed** | "One trace id follows a candidate: the application, the event payments consumed, the payment, the gateway's confirmation, and allocation receiving them, across four services and the queues between them. Here is a candidate at the end of that journey: seat, admit card with a QR anyone can check, rank in a numbered result revision, and every mark traced to the sheet, the key version and the normalisation version." |
| **2:15–2:50** Scenario 4 live, a worker killed | Controller → Step 2 Admit cards: **Arm the crash** (300) → **Release** 5000 → the run shows generating; a worker exits mid-chunk; the run reaches **completed** with every card → scroll up: **All guarantees hold** | "I've armed a crash: the next worker to make 300 cards dies mid-chunk. Its chunk was never acknowledged, so its lock expires and another worker takes it; cards already made are skipped and the PDF key is the same, so it's overwritten, not duplicated. Completed: every card, no gaps, no duplicates; the invariant check says so." |
| **2:50–3:00** Close | README | "Every scenario has an automated test, the runner re-checks every invariant after it, and the solution document says plainly what passes and what doesn't." |

**Tips:** talk about *why*, not where to click. If the crash run is slow, cut to the completed state; the run's own record shows the restart.
