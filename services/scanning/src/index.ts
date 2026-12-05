// Scanning service: receives answer-sheet batches from the 30 district hubs
// over poor networks.
//
//  POST /uploads              declare a batch (manifest + total size + fingerprint)
//                             -> an identical batch already ingested: duplicate_batch
//  PUT  /uploads/:id?offset=N one chunk; x-chunk-sha256 must match (no torn chunks)
//                             wrong offset -> 409 with the offset to resume from
//  GET  /uploads/:id          how many bytes arrived: where to resume
//  last byte received         -> ingest job (BullMQ `ingest`, job id = upload id)
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { clock, createQueue, createStorage, env, every, HttpError, runService } from '@ph/shared';
import { INGEST_QUEUE, SHEETS_BUCKET } from './ingest.ts';
import { inbox, outbox, SCHEMA, sheetConflicts, sheets, uploadParts, uploads } from './schema.ts';

const tables = { outbox, inbox };
const storage = createStorage();
const queue = createQueue<{ uploadId: string }>(INGEST_QUEUE, env('REDIS_URL'));
const MAX_CHUNK = 8 * 1024 * 1024;

async function enqueueIngest(uploadId: string) {
  const job = await queue.queue.getJob(uploadId);
  if (job) {
    const state = await job.getState();
    if (state !== 'completed' && state !== 'failed') return;
    await job.remove();
  }
  await queue.add('ingest', { uploadId }, { jobId: uploadId });
}

const NewUpload = z.object({
  hubId: z.string().min(1).max(40),
  batchId: z.string().min(1).max(80),
  batchSha256: z.string().regex(/^[0-9a-f]{64}$/),
  totalBytes: z.number().int().positive(),
  manifest: z.array(z.object({ sheetId: z.string().min(1).max(64), length: z.number().int().positive(), sha256: z.string().regex(/^[0-9a-f]{64}$/) })).min(1).max(20_000),
});

await runService({
  name: SCHEMA,
  tables,
  migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  jsonLimit: '8mb', // a 20,000-sheet manifest is about 2.6 MB of JSON
  background: ({ db, log }) => [
    // An upload fully received but never queued (crash between commit and enqueue).
    every(30_000, log, 'ingest sweeper', async () => {
      const stuck = await db.select({ id: uploads.id }).from(uploads).where(eq(uploads.status, 'received'));
      for (const u of stuck) await enqueueIngest(u.id);
    }),
  ],
  routes: (app, { db }) => {
    app.post('/uploads', async (req, res) => {
      const u = NewUpload.parse(req.body);
      if (u.manifest.reduce((n, m) => n + m.length, 0) !== u.totalBytes) throw new HttpError(400, 'manifest lengths do not add up to totalBytes');
      // The same batch was already fully ingested: no need to send a byte.
      const [dup] = await db
        .select({ id: uploads.id, hubId: uploads.hubId })
        .from(uploads)
        .where(and(eq(uploads.batchSha256, u.batchSha256), eq(uploads.status, 'ingested')))
        .limit(1);
      if (dup) return void res.status(200).json({ status: 'duplicate_batch', duplicateOf: dup.id, firstHub: dup.hubId });
      const id = randomUUID();
      await db.insert(uploads).values({ id, ...u, status: 'receiving', createdAt: clock.now() });
      res.status(201).json({ uploadId: id, receivedBytes: 0, status: 'receiving' });
    });

    app.get('/uploads/:id', async (req, res) => {
      const [up] = await db
        .select({ id: uploads.id, hubId: uploads.hubId, batchId: uploads.batchId, status: uploads.status, receivedBytes: uploads.receivedBytes, totalBytes: uploads.totalBytes, ingestResult: uploads.ingestResult, error: uploads.error })
        .from(uploads)
        .where(eq(uploads.id, z.uuid().parse(req.params.id)));
      if (!up) throw new HttpError(404, 'upload not found');
      res.json(up);
    });

    app.put('/uploads/:id', express.raw({ type: '*/*', limit: MAX_CHUNK }), async (req, res) => {
      const id = z.uuid().parse(req.params.id);
      const offset = z.coerce.number().int().min(0).parse(req.query.offset);
      const body = req.body as Buffer;
      if (!Buffer.isBuffer(body) || body.length === 0) throw new HttpError(400, 'empty chunk');
      const hash = createHash('sha256').update(body).digest('hex');
      if (hash !== req.header('x-chunk-sha256')) throw new HttpError(400, 'chunk fingerprint mismatch (torn or corrupted chunk); resend it');

      const result = await db.transaction(async (tx) => {
        const [up] = await tx.select().from(uploads).where(eq(uploads.id, id)).for('update');
        if (!up) throw new HttpError(404, 'upload not found');
        if (offset < up.receivedBytes) {
          // A replay of a chunk we already have (e.g. the ack was lost): fine if identical.
          const [p] = await tx.select().from(uploadParts).where(and(eq(uploadParts.uploadId, id), eq(uploadParts.offset, offset)));
          if (p && p.sha256 === hash) return { status: up.status, receivedBytes: up.receivedBytes, replay: true };
          throw new HttpError(409, `offset ${offset} already received; resume at ${up.receivedBytes}`);
        }
        if (up.status !== 'receiving') throw new HttpError(409, `upload is ${up.status}`);
        if (offset > up.receivedBytes) throw new HttpError(409, `expected offset ${up.receivedBytes}`);
        if (offset + body.length > up.totalBytes) throw new HttpError(400, 'chunk runs past totalBytes');

        const key = `uploads/${id}/${String(offset).padStart(12, '0')}`;
        await storage.put(SHEETS_BUCKET, key, body, 'application/octet-stream');
        await tx.insert(uploadParts).values({ uploadId: id, offset, length: body.length, sha256: hash, objectKey: key });
        const receivedBytes = up.receivedBytes + body.length;
        const done = receivedBytes === up.totalBytes;
        await tx
          .update(uploads)
          .set({ receivedBytes, ...(done ? { status: 'received' as const, completedAt: clock.now() } : {}) })
          .where(eq(uploads.id, id));
        return { status: done ? 'received' : 'receiving', receivedBytes, replay: false };
      });
      if (result.status === 'received') await enqueueIngest(id);
      res.json(result);
    });

    app.get('/uploads', async (_req, res) => {
      res.json(await db.select({ id: uploads.id, hubId: uploads.hubId, batchId: uploads.batchId, status: uploads.status, receivedBytes: uploads.receivedBytes, totalBytes: uploads.totalBytes, ingestResult: uploads.ingestResult }).from(uploads).orderBy(desc(uploads.createdAt)).limit(50));
    });

    // Event shapes this service has emitted, by version (scenario 17).
    app.get('/admin/event-versions', async (_req, res) => {
      res.json((await db.execute(sql`select type, version, count(*)::int as n from ${outbox} group by 1, 2 order by 1, 2`)).rows);
    });

    app.get('/sheets/:sheetId', async (req, res) => {
      const [s] = await db.select().from(sheets).where(eq(sheets.sheetId, req.params.sheetId));
      if (!s) throw new HttpError(404, 'sheet not found');
      res.json(s);
    });

    /**
     * Invariant 4: no sheet lost, none recorded twice.
     *  - every sheet in an ingested upload's manifest exists in `sheets`
     *  - each sheet has exactly one sheet_received event
     */
    app.get('/admin/invariants', async (_req, res) => {
      const lost = await db.execute(sql`
        select distinct m->>'sheetId' as sheet_id
          from ${uploads} u, jsonb_array_elements(u.manifest) m
         where u.status = 'ingested'
           and not exists (select 1 from ${sheets} s where s.sheet_id = m->>'sheetId')
         limit 100`);
      const events = await db.execute(sql`
        select envelope->>'aggregateId' as sheet_id, count(*)::int as n
          from ${outbox} where type = 'scanning.sheet_received'
         group by 1 having count(*) <> 1 limit 100`);
      const withoutEvent = await db.execute(sql`
        select s.sheet_id from ${sheets} s
         where not exists (select 1 from ${outbox} o where o.type = 'scanning.sheet_received' and o.envelope->>'aggregateId' = s.sheet_id)
         limit 100`);
      const [counts] = await db.select({ sheets: sql<number>`count(*)::int` }).from(sheets);
      const [conflicts] = await db.select({ n: sql<number>`count(*)::int` }).from(sheetConflicts);
      res.json({
        ok: lost.rows.length === 0 && events.rows.length === 0 && withoutEvent.rows.length === 0,
        sheets: counts?.sheets ?? 0,
        conflicts: conflicts?.n ?? 0,
        invariant4: { lostSheets: lost.rows, announcedNotOnce: events.rows, notAnnounced: withoutEvent.rows },
      });
    });
  },
});
