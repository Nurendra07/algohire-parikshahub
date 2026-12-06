# CLAUDE.md: ParikshaHub (Algohire take-home)

> **New session? Read `docs/HANDOVER.md` first.** It holds the goal, business context, architecture, status, bugs, gaps and TODO.

Event-driven exam platform. The brief is in the Algohire email (PDF). The approved plan is summarised in `docs/STATUS.md`, and the full architecture goes in `docs/solution.md`.
Deadline: **Sun 6 Dec 2026, 23:59 IST**. Never push after it.

## Working rules (mandatory)
1. **Graphify first.** Before reading or searching code, query the graph: `graphify query "<question>"`; also `graphify explain "X"` and `graphify affected "X"`. If `graphify-out/graph.json` does not exist yet, say so and read the source instead. Never claim graphify was consulted when it wasn't.
2. **Update the graph after every code change:** `graphify update .`
3. **Approval gate.** Propose each step (what changes and why), then wait for the owner's OK before building it. No silent changes.
4. **Explain as you go.** After each step, add what was built, why, and how to demo it to `docs/STATUS.md`. The owner must be able to explain and change every line live.
5. **Sticky note.** Keep `docs/STATUS.md` current with Where we are / Doing now / Next / Blocked / Decisions waiting.
6. **Never commit or add secrets or tokens.** Only `.env.example` holds placeholder values. `.env*`, keys and credentials are git-ignored. Demo logins are fake seed data. Run `git diff --cached` before every commit.
7. **Never run git commit or push.** The owner commits, or says when to. After each step, suggest a commit message.

## Architecture invariants (do not break)
- Each service owns its own Postgres **schema and DB user**. No service reads another's tables. Services talk only through events and APIs.
- Every state change that announces an event writes the event to that service's **outbox in the same transaction**. A relay then publishes it to **Redis Streams**.
- Consumers are idempotent: an `inbox(event_id)` table plus natural UNIQUE keys. They tolerate duplicate, late and out-of-order messages, and older or newer event versions.
- Bulk and slow work runs in **BullMQ** workers with retries, backoff, a dead-letter queue and priorities.
- Business invariants are enforced by **DB constraints**, not just code:
  - fee UNIQUE per applicant;
  - pre-materialised seat rows with UNIQUE(seat) and UNIQUE(candidate);
  - score UNIQUE(sheet, key_version).
- Time comes only from `clock.now()` (injectable). Never call `Date.now()` in domain code.
- Every request, job and event carries a `traceId`.
- Files (sheet images, admit-card PDFs) go in S3-compatible storage (SeaweedFS), not the DB. Answer keys and normalisation are versioned data.

## Stack
React+Vite · Node/Express/TypeScript · Postgres + Drizzle · Redis (Streams + BullMQ) · SeaweedFS (S3) · Docker Compose · vitest (+ fast-check).
Repo layout: `packages/shared`, `services/*`, `workers/*`, `simulators/*`, `web`, `scenario-runner`, `tests`, `load`, `docs`.
