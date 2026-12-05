// Admit-card generation, run by the admit-card WORKER.
//
// plan:  page through the published allocation (allocation API) and the
//        applicant details (applications API); write one `cards` row per
//        candidate with a deterministic chunk number; queue one job per chunk.
// chunk: render each queued card to a PDF, store it under a deterministic key
//        (cards/<application>/v<version>.pdf), mark it ready.
//
// Why a killed worker leaves no gaps and no duplicates (scenario 4):
//  - A chunk job that dies is not acked. BullMQ's lock expires and the job is
//    handed out again. The retry skips cards already 'ready'.
//  - Re-rendering a card writes the SAME object key (an overwrite, not a copy).
//  - UNIQUE(application, version) and one-valid-card-per-candidate are DB
//    constraints, so a duplicate card row cannot exist.
//  - The run completes only when no card of the run is still 'queued'.
import { createHash, randomUUID } from 'node:crypto';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { addToOutbox, clock, Events, PRIORITY, type Db, type Logger, type Storage, type Tx } from '@ph/shared';
import { cardRuns, cards, inbox, outbox, SCHEMA } from './schema.ts';

export const QUEUE = 'admitcards';
export const BUCKET = 'admit-cards';
export const CHUNK_SIZE = 250;
export const CRASH_KEY = 'fault:admitcards:crash_after';

export const SHIFT_TIMES: Record<number, string> = {
  1: '10 Jan 2027, 09:30-12:00 IST',
  2: '10 Jan 2027, 14:30-17:00 IST',
  3: '11 Jan 2027, 09:30-12:00 IST',
};

export type Deps = {
  db: Db;
  log: Logger;
  storage: Storage;
  redis: Redis;
  enqueueChunk: (cardRunId: string, chunkNo: number, priority: number) => Promise<unknown>;
  allocationUrl: string;
  applicationsUrl: string;
  publicBaseUrl: string;
};

type Card = typeof cards.$inferSelect;

export async function renderCardPdf(card: Card, verifyUrl: string, photo?: Buffer | null): Promise<Buffer> {
  const qr = await QRCode.toBuffer(verifyUrl, { margin: 1, width: 160 });
  const doc = new PDFDocument({ size: 'A5', margin: 36, info: { Title: `Admit card ${card.applicationNo}` } });
  const chunks: Buffer[] = [];
  doc.on('data', (b: Buffer) => chunks.push(b));
  const done = new Promise<Buffer>((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));

  doc.fontSize(14).text('Saptagiri State Recruitment Board', { align: 'center' });
  doc.fontSize(11).text('Written Examination 2027: ADMIT CARD', { align: 'center' }).moveDown();
  doc.rect(doc.page.width - 36 - 90, 100, 90, 110).stroke();
  let placed = false;
  if (photo) {
    try {
      doc.image(photo, doc.page.width - 36 - 88, 102, { fit: [86, 106] });
      placed = true;
    } catch {
      placed = false; // not a JPEG/PNG: fall through to the placeholder
    }
  }
  if (!placed) doc.fontSize(8).text(card.photoKey ? `Photo ref ${card.photoKey.slice(-8)}` : 'Affix photo', doc.page.width - 36 - 80, 150, { width: 70, align: 'center' });
  doc.fontSize(10).text('', 36, 100);
  const line = (k: string, v: string) => doc.font('Helvetica-Bold').text(`${k}: `, { continued: true }).font('Helvetica').text(v);
  line('Roll / Application No', String(card.applicationNo));
  line('Name', card.name);
  line('Date of birth', card.dob);
  line('Centre', `${card.centreName} (District ${card.district})`);
  line('Shift', `${card.shift}: ${SHIFT_TIMES[card.shift] ?? ''}`);
  line('Seat', String(card.seatNo));
  line('Card version', String(card.version));
  doc.image(qr, 36, 260, { width: 110 });
  doc.fontSize(7).text(`Scan to verify. Card ${card.id}`, 36, 375);
  doc.fontSize(7).text('This card is valid only if the QR check shows VALID.', 36, 390);
  doc.end();
  return done;
}

async function getJson<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`${init?.method ?? 'GET'} ${url} -> ${r.status}`);
  return (await r.json()) as T;
}

type Assignment = { applicationId: string; centreId: number; centreName: string; district: number; shift: number; seatNo: number };
type Profile = { id: string; applicationNo: number; name: string; dob: string; photoKey: string | null };

/** Build the card rows for a run, then queue one job per chunk. Safe to repeat. */
export async function planRun(d: Deps, cardRunId: string): Promise<void> {
  const [run] = await d.db.select().from(cardRuns).where(eq(cardRuns.id, cardRunId));
  if (!run) throw new Error(`card run ${cardRunId} not found`);

  if (run.status === 'planning') {
    // Continue numbering after any cards an earlier (crashed) attempt wrote.
    const [{ n }] = (await d.db.select({ n: sql<number>`count(*)::int` }).from(cards).where(eq(cards.cardRunId, cardRunId))) as [{ n: number }];
    let planned = n;
    let seen = 0;
    let after: string | null = run.afterApplicationId;
    const limit = run.limitN ?? Number.MAX_SAFE_INTEGER;

    while (seen < limit) {
      const pageSize = Math.min(2_000, limit - seen);
      const qs = new URLSearchParams({ limit: String(pageSize), ...(after ? { after } : {}), ...(run.centreId ? { centreId: String(run.centreId) } : {}) });
      const page = await getJson<{ items: Assignment[]; next: string | null }>(`${d.allocationUrl}/allocation/runs/${run.allocationRunId}/assignments?${qs}`);
      if (page.items.length === 0) break;
      seen += page.items.length;
      after = page.items[page.items.length - 1]!.applicationId;

      const ids = page.items.map((a) => a.applicationId);
      const profiles = new Map(
        (await getJson<Profile[]>(`${d.applicationsUrl}/applications/lookup`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ids }),
        })).map((p) => [p.id, p]),
      );

      await d.db.transaction(async (tx) => {
        const existing = await tx.select().from(cards).where(and(inArray(cards.applicationId, ids), ne(cards.status, 'invalid')));
        const valid = new Map(existing.map((c) => [c.applicationId, c]));
        const rows: (typeof cards.$inferInsert)[] = [];
        for (const a of page.items) {
          const old = valid.get(a.applicationId);
          // Same seat already on a valid card: nothing to do.
          if (old && old.centreId === a.centreId && old.shift === a.shift && old.seatNo === a.seatNo) continue;
          const p = profiles.get(a.applicationId);
          if (!p) throw new Error(`no applicant details for ${a.applicationId}`);
          if (old) {
            await tx.update(cards).set({ status: 'invalid', invalidatedAt: clock.now(), invalidReason: 'seat_changed' }).where(eq(cards.id, old.id));
            await addToOutbox(tx, { outbox, inbox }, Events.AdmitCardInvalidated.make({ producer: SCHEMA, aggregateId: a.applicationId, payload: { cardId: old.id, applicationId: a.applicationId, version: old.version, reason: 'seat_changed' } }));
          }
          rows.push({
            id: randomUUID(),
            applicationId: a.applicationId,
            version: (old?.version ?? 0) + 1,
            cardRunId,
            allocationRunId: run.allocationRunId,
            chunkNo: Math.floor(planned / CHUNK_SIZE),
            priority: PRIORITY.bulk,
            status: 'queued',
            applicationNo: p.applicationNo,
            name: p.name,
            dob: p.dob,
            photoKey: p.photoKey,
            centreId: a.centreId,
            centreName: a.centreName,
            district: a.district,
            shift: a.shift,
            seatNo: a.seatNo,
            queuedAt: clock.now(),
          });
          planned++;
        }
        if (rows.length) await tx.insert(cards).values(rows).onConflictDoNothing();
      });
      if (!page.next) break;
    }

    const [{ total }] = (await d.db.select({ total: sql<number>`count(*)::int` }).from(cards).where(eq(cards.cardRunId, cardRunId))) as [{ total: number }];
    await d.db
      .update(cardRuns)
      .set({ status: 'generating', total, chunks: Math.ceil(total / CHUNK_SIZE), plannedAt: clock.now() })
      .where(and(eq(cardRuns.id, cardRunId), eq(cardRuns.status, 'planning')));
    d.log.info({ cardRunId, total }, 'card run planned');
  }

  // (Re)queue every chunk that still has queued cards. Job ids are stable, so
  // a chunk already waiting or running is not queued twice.
  const pending = await d.db
    .selectDistinct({ chunkNo: cards.chunkNo })
    .from(cards)
    .where(and(eq(cards.cardRunId, cardRunId), eq(cards.status, 'queued')))
    .orderBy(asc(cards.chunkNo));
  for (const { chunkNo } of pending) await d.enqueueChunk(cardRunId, chunkNo, PRIORITY.bulk);
  await checkCompletion(d, cardRunId);
}

/** Render and store every still-queued card of one chunk. */
export async function generateChunk(d: Deps, cardRunId: string, chunkNo: number): Promise<number> {
  const todo = await d.db
    .select()
    .from(cards)
    .where(and(eq(cards.cardRunId, cardRunId), eq(cards.chunkNo, chunkNo), eq(cards.status, 'queued')))
    .orderBy(asc(cards.applicationId));
  if (todo.length === 0) {
    // A reissue job can arrive before the transaction that created its card
    // commits. If the run should hold more cards than are visible, retry shortly
    // instead of declaring the run complete.
    const [run] = await d.db.select().from(cardRuns).where(eq(cardRuns.id, cardRunId));
    const [{ n }] = (await d.db.select({ n: sql<number>`count(*)::int` }).from(cards).where(eq(cards.cardRunId, cardRunId))) as [{ n: number }];
    if (run && run.total !== null && n < run.total) throw new Error(`card run ${cardRunId}: cards not visible yet (${n}/${run.total}); retrying`);
  }
  for (const card of todo) {
    await generateOne(d, card);
    await maybeCrash(d);
  }
  await checkCompletion(d, cardRunId);
  return todo.length;
}

export async function generateOne(d: Deps, card: Card): Promise<void> {
  let photo: Buffer | null = null;
  if (card.photoKey) {
    const r = await fetch(`${d.applicationsUrl}/applications/${card.applicationId}/photo`, { signal: AbortSignal.timeout(10_000) });
    if (r.ok) photo = Buffer.from(await r.arrayBuffer());
  }
  const pdf = await renderCardPdf(card, `${d.publicBaseUrl}/verify/${card.id}`, photo);
  const key = `cards/${card.applicationId}/v${card.version}.pdf`;
  await d.storage.put(BUCKET, key, pdf, 'application/pdf');
  await d.db
    .update(cards)
    .set({ status: 'ready', objectKey: key, sha256: createHash('sha256').update(pdf).digest('hex'), generatedAt: clock.now() })
    .where(and(eq(cards.id, card.id), eq(cards.status, 'queued')));
}

/** Fault injection for tests and demos: exit hard after N more cards. */
async function maybeCrash(d: Deps) {
  if (!(await d.redis.exists(CRASH_KEY))) return;
  const left = await d.redis.decr(CRASH_KEY);
  if (left <= 0) {
    await d.redis.del(CRASH_KEY);
    d.log.warn('fault injection: worker crashing now (mid-chunk)');
    process.exit(137);
  }
}

/** Mark the run completed once no card of it is queued (exactly once). */
export async function checkCompletion(d: Deps, cardRunId: string): Promise<void> {
  const [{ queued }] = (await d.db
    .select({ queued: sql<number>`count(*)::int` })
    .from(cards)
    .where(and(eq(cards.cardRunId, cardRunId), eq(cards.status, 'queued')))) as [{ queued: number }];
  if (queued > 0) return;
  await d.db.transaction(async (tx) => {
    const [run] = await tx
      .update(cardRuns)
      .set({ status: 'completed', completedAt: clock.now() })
      .where(and(eq(cardRuns.id, cardRunId), eq(cardRuns.status, 'generating')))
      .returning();
    if (!run) return;
    const durationMs = run.completedAt!.getTime() - run.createdAt.getTime();
    await tx.update(cardRuns).set({ durationMs }).where(eq(cardRuns.id, cardRunId));
    await addToOutbox(tx, { outbox, inbox }, Events.AdmitCardRunCompleted.make({ producer: SCHEMA, aggregateId: cardRunId, payload: { cardRunId, allocationRunId: run.allocationRunId, total: run.total ?? 0, durationMs } }));
    d.log.info({ cardRunId, total: run.total, durationMs }, 'card run completed');
  });
}

/**
 * Reissue ONE candidate's card at urgent priority (photo changed, seat moved).
 *  - a READY card: invalidate it and queue version N+1 in a tiny run of its
 *    own, with priority 1, so it jumps ahead of any bulk chunk (priority 10);
 *  - a card still QUEUED in a bulk run: it was never issued, so update it in
 *    place; it is generated in its turn with the new details.
 * Runs inside the caller's transaction; returns the new card run (if any) to queue.
 */
export async function reissueCard(
  tx: Tx,
  applicationId: string,
  change: { reason: string; photoKey?: string; seat?: { centreId: number; centreName: string; district: number; shift: number; seatNo: number; allocationRunId: string } },
): Promise<string | null> {
  const [cur] = await tx.select().from(cards).where(and(eq(cards.applicationId, applicationId), ne(cards.status, 'invalid'))).for('update');
  if (!cur) return null; // no card released for this candidate yet
  const details = { ...(change.photoKey ? { photoKey: change.photoKey } : {}), ...(change.seat ?? {}) };
  if (cur.status === 'queued') {
    await tx.update(cards).set(details).where(eq(cards.id, cur.id));
    return null;
  }
  const now = clock.now();
  await tx.update(cards).set({ status: 'invalid', invalidatedAt: now, invalidReason: change.reason }).where(eq(cards.id, cur.id));
  await addToOutbox(tx, { outbox, inbox }, Events.AdmitCardInvalidated.make({ producer: SCHEMA, aggregateId: applicationId, payload: { cardId: cur.id, applicationId, version: cur.version, reason: change.reason } }));
  const runId = randomUUID();
  await tx.insert(cardRuns).values({ id: runId, allocationRunId: change.seat?.allocationRunId ?? cur.allocationRunId, status: 'generating', limitN: 1, total: 1, chunks: 1, createdAt: now, plannedAt: now });
  const { id: _id, status: _s, objectKey: _o, sha256: _h, generatedAt: _g, invalidatedAt: _i, invalidReason: _r, ...keep } = cur;
  await tx.insert(cards).values({ ...keep, ...details, id: randomUUID(), version: cur.version + 1, cardRunId: runId, chunkNo: 0, priority: PRIORITY.urgent, status: 'queued', queuedAt: now });
  return runId;
}
