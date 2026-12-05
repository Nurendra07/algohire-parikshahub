// Admit-cards service: releases admit cards, tracks every card version,
// answers "where is my card", serves the PDF and the public QR check.
// Generation itself runs in the admit-card WORKER (workers/admitcards).
//
//  allocation.published          -> remember the published allocation run
//  POST /admin/card-runs         -> release cards (queues a 'plan' job)
//  GET  /admit-cards/candidates/:id      -> status (queued/ready) + details
//  GET  /admit-cards/candidates/:id/pdf  -> the PDF
//  GET  /verify/:cardId          -> public QR check: VALID or INVALID (invariant 8)
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { and, desc, eq, lt, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { clock, createQueue, createStorage, env, every, Events, HttpError, runService, streamFor } from '@ph/shared';
import { BUCKET, CRASH_KEY, QUEUE, reissueCard, SHIFT_TIMES } from './generate.ts';
import { cardRuns, cards, inbox, outbox, SCHEMA, settings } from './schema.ts';

const tables = { outbox, inbox };
const queue = createQueue<{ kind: 'plan' | 'chunk'; cardRunId: string; chunkNo?: number }>(QUEUE, env('REDIS_URL'));
const storage = createStorage();

/** Add a job with a stable id; replace it only if the old one already finished. */
export async function addOnce(jobId: string, data: { kind: 'plan' | 'chunk'; cardRunId: string; chunkNo?: number }, priority: number) {
  const job = await queue.queue.getJob(jobId);
  if (job) {
    const state = await job.getState();
    if (state !== 'completed' && state !== 'failed') return;
    await job.remove();
  }
  await queue.add(data.kind, data, { jobId, priority });
}

// Reissue runs created inside event transactions are queued right after (the
// 30 s sweeper also re-queues any generating run, so a crash here loses nothing).
const pendingUrgent: string[] = [];
setInterval(() => {
  for (let id = pendingUrgent.shift(); id; id = pendingUrgent.shift()) {
    void addOnce(`chunk-${id}-0`, { kind: 'chunk', cardRunId: id, chunkNo: 0 }, 1);
  }
}, 200).unref();

const maskName = (name: string) =>
  name
    .split(' ')
    .map((w) => (w ? `${w[0]}${'*'.repeat(Math.max(1, w.length - 1))}` : w))
    .join(' ');

await runService({
  name: SCHEMA,
  tables,
  migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  subscribe: [streamFor('allocation'), streamFor('applications')],
  handlers: () => ({
    // Seat moved (centre cancelled): reissue just this card, urgently; the old one becomes invalid.
    [Events.SeatChanged.type]: async (tx, e) => {
      if (!Events.SeatChanged.is(e)) return;
      const p = e.payload;
      const runId = await reissueCard(tx, p.applicationId, { reason: 'centre_cancelled', seat: { centreId: p.centreId, centreName: p.centreName, district: p.district, shift: p.shift, seatNo: p.seatNo, allocationRunId: p.runId } });
      if (runId) pendingUrgent.push(runId);
    },
    // Photo changed after the card was generated: reissue just this card, urgently.
    [Events.PhotoUpdated.type]: async (tx, e) => {
      if (!Events.PhotoUpdated.is(e)) return;
      const runId = await reissueCard(tx, e.payload.applicationId, { reason: 'photo_updated', photoKey: e.payload.photoKey });
      if (runId) pendingUrgent.push(runId);
    },
    [Events.AllocationPublished.type]: async (tx, e) => {
      if (!Events.AllocationPublished.is(e)) return;
      await tx
        .insert(settings)
        .values({ key: 'current_allocation_run', value: e.payload.runId })
        .onConflictDoUpdate({ target: settings.key, set: { value: e.payload.runId } });
    },
  }),
  background: ({ db, log }) => [
    // Sweeper: re-queue work for runs still generating (e.g. a chunk that went
    // to the dead-letter queue, or a lost job). The plan job only re-queues.
    every(30_000, log, 'card-run sweeper', async () => {
      const active = await db.select({ id: cardRuns.id }).from(cardRuns).where(eq(cardRuns.status, 'generating'));
      for (const r of active) await addOnce(`plan-${r.id}`, { kind: 'plan', cardRunId: r.id }, 5);
    }),
  ],
  routes: (app, { db, redis }) => {
    app.post('/admin/card-runs', async (req, res) => {
      const { afterApplicationId, limit, centreId } = z
        .object({ afterApplicationId: z.uuid().optional(), limit: z.number().int().min(1).optional(), centreId: z.number().int().optional() })
        .parse(req.body ?? {});
      const [cur] = await db.select().from(settings).where(eq(settings.key, 'current_allocation_run'));
      if (!cur) throw new HttpError(409, 'no published allocation yet');
      const id = randomUUID();
      await db.insert(cardRuns).values({ id, allocationRunId: cur.value, status: 'planning', afterApplicationId, limitN: limit, centreId, createdAt: clock.now() });
      await addOnce(`plan-${id}`, { kind: 'plan', cardRunId: id }, 5);
      res.status(202).json({ cardRunId: id, allocationRunId: cur.value });
    });

    app.get('/admin/card-runs', async (_req, res) => {
      res.json(await db.select().from(cardRuns).orderBy(desc(cardRuns.createdAt)).limit(20));
    });

    app.get('/admin/card-runs/:id', async (req, res) => {
      const id = z.uuid().parse(req.params.id);
      const [run] = await db.select().from(cardRuns).where(eq(cardRuns.id, id));
      if (!run) throw new HttpError(404, 'card run not found');
      const counts = await db.select({ status: cards.status, n: sql<number>`count(*)::int` }).from(cards).where(eq(cards.cardRunId, id)).groupBy(cards.status);
      res.json({ ...run, counts: Object.fromEntries(counts.map((c) => [c.status, c.n])) });
    });

    // Where is my card? (scenario 6 reads this while generation runs)
    app.get('/admit-cards/candidates/:applicationId', async (req, res) => {
      const applicationId = z.uuid().parse(req.params.applicationId);
      const [card] = await db.select().from(cards).where(and(eq(cards.applicationId, applicationId), ne(cards.status, 'invalid')));
      if (!card) return void res.status(404).json({ status: 'not_released', message: 'Admit cards have not been released for you yet.' });
      let ahead: number | undefined;
      if (card.status === 'queued') {
        const [r] = await db
          .select({ n: sql<number>`count(*)::int` })
          .from(cards)
          .where(and(eq(cards.status, 'queued'), or(lt(cards.priority, card.priority), and(eq(cards.priority, card.priority), lt(cards.queuedAt, card.queuedAt)), and(eq(cards.priority, card.priority), eq(cards.queuedAt, card.queuedAt), lt(cards.chunkNo, card.chunkNo)))));
        ahead = r?.n;
      }
      res.json({
        status: card.status,
        aheadOfYou: ahead,
        cardId: card.id,
        version: card.version,
        centre: card.centreName,
        district: card.district,
        shift: card.shift,
        shiftTime: SHIFT_TIMES[card.shift],
        seatNo: card.seatNo,
      });
    });

    app.get('/admit-cards/candidates/:applicationId/pdf', async (req, res) => {
      const applicationId = z.uuid().parse(req.params.applicationId);
      const [card] = await db.select().from(cards).where(and(eq(cards.applicationId, applicationId), ne(cards.status, 'invalid')));
      if (!card || card.status !== 'ready' || !card.objectKey) throw new HttpError(409, `card not ready (status: ${card?.status ?? 'not_released'})`);
      const pdf = await storage.get(BUCKET, card.objectKey);
      res.setHeader('content-type', 'application/pdf');
      res.setHeader('content-disposition', `inline; filename="admit-card-${card.applicationNo}-v${card.version}.pdf"`);
      res.send(pdf);
    });

    // Public QR check. Shows validity and exam details, never personal details beyond a masked name.
    app.get('/verify/:cardId', async (req, res) => {
      const cardId = z.uuid().parse(req.params.cardId);
      const [card] = await db.select().from(cards).where(eq(cards.id, cardId));
      if (!card) throw new HttpError(404, 'unknown card');
      const valid = card.status === 'ready';
      res.json({
        result: valid ? 'VALID' : 'INVALID',
        status: card.status,
        reason: card.invalidReason ?? undefined,
        version: card.version,
        applicationNo: card.applicationNo,
        name: maskName(card.name),
        centre: card.centreName,
        shift: card.shift,
        seatNo: card.seatNo,
      });
    });

    // Fault injection: the next worker to generate N more cards exits mid-chunk.
    app.post('/admin/faults', async (req, res) => {
      const { crashAfter } = z.object({ crashAfter: z.number().int().min(0) }).parse(req.body);
      if (crashAfter === 0) await redis.del(CRASH_KEY);
      else await redis.set(CRASH_KEY, String(crashAfter));
      res.json({ crashAfter });
    });

    // Scenario 4 / invariant 8 checks for a run.
    app.get('/admin/invariants', async (req, res) => {
      const q = z.object({ cardRunId: z.uuid().optional() }).parse(req.query);
      const [run] = q.cardRunId
        ? await db.select().from(cardRuns).where(eq(cardRuns.id, q.cardRunId))
        : await db.select().from(cardRuns).orderBy(desc(cardRuns.createdAt)).limit(1);
      if (!run) return void res.json({ ok: true, note: 'no card runs yet' });
      const cardRunId = run.id;
      const counts = await db.select({ status: cards.status, n: sql<number>`count(*)::int` }).from(cards).where(eq(cards.cardRunId, cardRunId)).groupBy(cards.status);
      const byStatus = Object.fromEntries(counts.map((c) => [c.status, c.n])) as Record<string, number>;
      const twoValid = await db.execute(sql`select application_id from ${cards} where status <> 'invalid' group by application_id having count(*) > 1`);
      // Every ready card's PDF must exist in storage (checked fully for small runs, sampled for big ones).
      const ready = await db
        .select({ id: cards.id, key: cards.objectKey })
        .from(cards)
        .where(and(eq(cards.cardRunId, cardRunId), eq(cards.status, 'ready')))
        .orderBy(sql`random()`)
        .limit(2_000);
      const missing: string[] = [];
      for (const c of ready) if (!c.key || !(await storage.exists(BUCKET, c.key))) missing.push(c.id);
      const gaps = run.status === 'completed' ? (byStatus.queued ?? 0) : null;
      res.json({
        ok: twoValid.rows.length === 0 && missing.length === 0 && (gaps === null || gaps === 0),
        run,
        counts: byStatus,
        noGaps: { completed: run.status === 'completed', stillQueued: byStatus.queued ?? 0 },
        noDuplicates: { candidatesWithTwoValidCards: twoValid.rows },
        storage: { checked: ready.length, missingObjects: missing },
      });
    });
  },
});
