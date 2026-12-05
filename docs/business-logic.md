# ParikshaHub: business logic and decisions

This is the plain-language rulebook: what the platform does at each stage, the rules it enforces, and where the brief left room so we had to decide. It becomes the "derived requirements" part of `solution.md`.

## The flow
Apply and pay → seat allocation → admit card → exam → scan → score → objections → revised key → re-score → normalise → publish → notify (candidates and departments).

## Scale we design for
These are the brief's numbers, and the design targets.
- **9 lakh applicants**: about 3 lakh per shift, 3 shifts over 2 days.
- **450 centres** of 200–1,200 seats, in 30 districts.
- **2 lakh sheet images a night**, from 30 hubs.
- **Result day:** 20 lakh lookups in the first hour, and 9 lakh notifications within 30 minutes.

**Demo data:**
- The deployed demo holds the **full 9 lakh applicants**. Allocation and scoring run at full scale, because rows are cheap.
- The heavy per-candidate file work (admit-card PDFs, sheet images) takes a configurable size, so a scenario finishes while someone watches.
- We measure throughput (for example, cards per second per worker) and project it to full scale in `operations.md`.

---

## 1. Fees (invariant 1)
- The exam fee is ₹500, or ₹0 for an applicant eligible for the waiver.
- Waiver eligibility is a category the applicant declares on the application. Verifying it is out of scope (assumption A1).
- **The gateway confirms in two ways: a callback and a status query. They can disagree.**
  - **Decision:** a callback is only a *hint*. On any callback, and for any payment stuck after a timeout, we ask the **status query, which is the truth**.
  - A background reconciler re-checks every payment that is still unresolved.
- **One fee record per applicant**, enforced by a UNIQUE constraint in the database. A duplicate or late callback finds the fee already paid and changes nothing.
- **A new attempt can't start while a previous one is unresolved.** We first ask the gateway what happened to the old one. This prevents most double charges.
- **Safety net:** if the gateway really did capture money twice, the extra capture is refunded automatically. Refunds are UNIQUE per captured payment, so each is refunded exactly once.
- **Objections cost ₹100 per question.** If an objection is upheld, every candidate who paid to object to that question gets their ₹100 back, once (assumption A2).

## 2. Seat allocation (invariants 2 and 3)
- Capacity is **per centre, per shift**. A 600-seat centre holds 600 candidates in each shift (assumption A3).
- The board assigns the shift; each candidate sits exactly one.
- Each applicant gives 3 district preferences. **Order of allocation:**
  1. Candidates with accessibility needs go first, into **ground-floor** seats.
  2. Everyone else follows, by district preference, then by earlier application time.
- A candidate who needs a scribe also takes an extra ground-floor seat for the scribe, counted against capacity (assumption A4).
- Every seat exists as its own row in the database, and a seat can be assigned only once (UNIQUE). Each candidate can hold only one seat (UNIQUE). So overfilling is impossible, even with a bug in the code.
- **The same input always gives the same result.** Ordering is fixed (time, then ID) and nothing is random. A re-run produces an identical result hash.
- **When a centre cancels:** only its candidates move, into free seats in the same district first, then their next preference. Nobody else moves. The moved candidates get new admit cards, their old ones become invalid, and each is notified once.

## 3. Admit cards (invariant 8)
- One PDF per candidate, with photo, centre, shift and a QR code anyone can check.
- **Cards have version numbers.** A new photo or a moved centre means a new version, and the old one becomes invalid everywhere, including when its QR code is scanned.
- **Priority:** a single reissue goes into an urgent queue, ahead of the bulk run.
- **A worker crash mid-run:** its unfinished jobs are retried. Cards are UNIQUE per (candidate, version) and file names are deterministic, so there are no gaps and no duplicates.
- While generation is still running, a candidate sees where their card is ("queued / generating / ready") from a status store that serves cheap reads.

## 4. Scanning (invariant 4)
- Hubs upload in chunks. After a broken connection they **resume** from the last chunk they sent.
- Every sheet has a barcode ID and a content fingerprint (a hash). **If a batch is uploaded twice**, the second copy is recognised and ignored, and the response says so.
- Sheets a machine can't read go to a **review queue** for people.
- A **corrupt image** goes to a dead-letter queue and raises an alert. It never blocks the sheets behind it.
- A sheet arriving for a candidate marked absent is **flagged, not scored**. Attendance may arrive late or out of order.

## 5. Scoring (invariant 5)
- Correct answer **+1**, wrong **−0.25**, blank **0**. 150 questions per shift, with a different paper in each shift.
- A **dropped question** gives everyone +1. A question with **several correct answers** accepts any of them.
- **Answer keys are versioned data:** a provisional key, then a revised one.
- A score is UNIQUE per (sheet, key version), so a sheet is never scored twice against the same key.
- **Traceability:** every mark records its sheet image, its key version and its normalisation version.
- **Revised key:** the affected sheets are re-scored, normalisation is recomputed, and candidates see why their marks changed. For example: "Q17 dropped: +1; Q42 now accepts B or C: +1.25".

## 6. Normalisation
Each shift has a different paper, so marks are normalised:

`normalised = (raw − shift mean) ÷ shift standard deviation × overall standard deviation + overall mean`, rounded to 2 decimal places.

**Worked example:**
- Shift: mean 60, standard deviation 10.
- Overall: mean 65, standard deviation 12.
- A raw score of 70 gives (70−60)/10 = 1, then 1×12 + 65 = **77.00**.

**When must scoring wait? (scenario 8)**
- Scoring of other sheets never waits for the review queue.
- A **shift's normalisation must wait** until that shift's review queue is empty, because one missing sheet changes the shift's mean and standard deviation.
- Publication waits for normalisation.

## 7. Merit
Candidates are ranked by normalised marks. Ties go to fewer wrong answers, then to the earlier date of birth. If both are still equal, the lower application number wins, so the result is deterministic (our addition).

## 8. Publication and revisions (invariants 6, 7 and 10)
- **Readiness gate:** results are published only when every sheet has been scored against the final key and every shift is normalised.
- Results are **built in advance** into a read model (a separate store for fast lookups) and stay hidden until the announced minute. At that minute, a switch makes them visible to everyone at once.
- The read model keeps answering lookups even when the scoring services are down.
- A correction is a **new numbered revision with a reason**, never a silent edit. The candidate and the affected departments see the change.
- Candidates see only their own data: no one else's personal details, photo or answer sheet.

## 9. Notifications (invariant 9)
- **SMS goes first** (cheap). Its limit is 100 messages a second, and it silently loses about 2%.
- Anyone with **no delivery receipt within the timeout gets WhatsApp** (more reliable, costs more, its receipts arrive late).
- A log records each (candidate, channel, message) once, so nobody gets the same message twice on the same channel.
- Getting one message on SMS and one on WhatsApp is allowed.

## 10. Departments
- Notifications to departments are **signed** (an HMAC signature), so a department can check they came from the board.
- They carry **sequence numbers**, so a department can spot a gap.
- They are **retried with increasing waits for days**. A department whose server was down for a day still receives every change once it's back.

---

## Where the stakeholders disagree, and what we decided
| Conflict | Decision |
|---|---|
| Chairman: "never wrong" *and* "on the exact minute" | Correctness wins. The minute is confirmed only after the readiness gate passes. |
| "Everyone at once" vs 9 lakh notifications that take 30 minutes | The website shows results at the exact minute. Notifications only announce that results are out. |
| "By preference, then application time" vs accessibility | Accessibility needs are met first; the fairness rule applies to everyone else. |
| Cheap but lossy SMS vs reliable but costly WhatsApp | SMS first, and WhatsApp only for people SMS didn't reach. |
| Callback vs status query disagree | The status query is the truth; a callback only triggers a check. |
| Publish on time vs sheets waiting for people to review them | Scoring continues; the shift's normalisation and the publication wait. |

## Assumptions (not confirmed by Algohire; the brief leaves them open)
- **A1.** Waiver eligibility is self-declared on the application.
- **A2.** An upheld objection refunds every candidate who paid to object to that question.
- **A3.** Capacity is per centre per shift, and the board assigns shifts.
- **A4.** A scribe uses an extra ground-floor seat.
- **A5.** Ties left after wrong answers and date of birth go to the lower application number.
- **A6.** The live deployment holds full-scale applicant data. File-heavy runs are sized so they can be demoed.
