// Applications service: owns the applicant's profile and whether their
// application is complete (fee paid or waived).
//
//  POST /applications      -> applications.submitted (payments opens a charge)
//  payments.succeeded      -> fee_status 'paid' -> applications.confirmed
//  waived applicants are confirmed immediately (in the same transaction)
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import express from 'express';
import { addToOutbox, clock, createStorage, Events, HttpError, runService, streamFor, type Tx } from '@ph/shared';
import { applications, inbox, outbox, SCHEMA } from './schema.ts';
import { seedApplicants, seedStatus } from './seed.ts';

export const EXAM_FEE_PAISE = 500_00;
const tables = { outbox, inbox };
const storage = createStorage();

const NewApplication = z.object({
  name: z.string().min(1).max(120),
  dob: z.iso.date(),
  email: z.email(),
  phone: z.string().regex(/^[0-9]{10}$/),
  category: z.string().min(1).max(20),
  waiverEligible: z.boolean().default(false),
  districtPrefs: z.array(z.number().int().min(1).max(30)).length(3),
  needsGroundFloor: z.boolean().default(false),
  needsScribe: z.boolean().default(false),
});

type Row = typeof applications.$inferSelect;

function confirmedEvent(a: Row, feeStatus: 'paid' | 'waived') {
  return Events.ApplicationConfirmed.make({
    producer: SCHEMA,
    aggregateId: a.id,
    payload: {
      applicationId: a.id,
      applicationNo: a.applicationNo,
      appliedAt: a.appliedAt.toISOString(),
      dob: a.dob,
      districtPrefs: [a.district1, a.district2, a.district3],
      // A scribe also needs a ground-floor seat (assumption A4).
      needsGroundFloor: a.needsGroundFloor || a.needsScribe,
      needsScribe: a.needsScribe,
      feeStatus,
    },
  });
}

await runService({
  name: SCHEMA,
  tables,
  migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  subscribe: [streamFor('payments')],
  handlers: () => ({
    [Events.PaymentSucceeded.type]: async (tx: Tx, e) => {
      if (!Events.PaymentSucceeded.is(e) || e.payload.purpose !== 'exam_fee') return;
      // Conditional update: only a 'due' application moves to 'paid', once.
      const [a] = await tx
        .update(applications)
        .set({ feeStatus: 'paid', confirmedAt: clock.now() })
        .where(and(eq(applications.id, e.payload.applicationId), eq(applications.feeStatus, 'due')))
        .returning();
      if (a) await addToOutbox(tx, tables, confirmedEvent(a, 'paid'));
    },
  }),
  routes: (app, { db, log }) => {
    // Demo/load data. Runs in the background; poll GET /admin/seed.
    app.post('/admin/seed', async (req, res) => {
      const { count, seed } = z.object({ count: z.number().int().min(1).max(2_000_000), seed: z.number().int().default(42) }).parse(req.body);
      if (seedStatus.state === 'running') throw new HttpError(409, 'a seed is already running');
      void seedApplicants(db, log, count, seed);
      res.status(202).json({ started: true, count, seed });
    });
    app.get('/admin/seed', (_req, res) => {
      res.json(seedStatus);
    });
    app.get('/admin/stats', async (_req, res) => {
      const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(applications);
      res.json({ applications: r?.n ?? 0 });
    });

    app.post('/applications', async (req, res) => {
      const input = NewApplication.parse(req.body);
      const id = randomUUID();
      const waived = input.waiverEligible;
      const row = await db.transaction(async (tx) => {
        const [a] = await tx
          .insert(applications)
          .values({
            id,
            name: input.name,
            dob: input.dob,
            email: input.email,
            phone: input.phone,
            category: input.category,
            waiverEligible: waived,
            district1: input.districtPrefs[0]!,
            district2: input.districtPrefs[1]!,
            district3: input.districtPrefs[2]!,
            needsGroundFloor: input.needsGroundFloor,
            needsScribe: input.needsScribe,
            appliedAt: clock.now(),
            feeStatus: waived ? 'waived' : 'due',
            confirmedAt: waived ? clock.now() : null,
          })
          .returning();
        await addToOutbox(
          tx,
          tables,
          Events.ApplicationSubmitted.make({
            producer: SCHEMA,
            aggregateId: id,
            payload: {
              applicationId: id,
              applicationNo: a!.applicationNo,
              feeAmountPaise: waived ? 0 : EXAM_FEE_PAISE,
              appliedAt: a!.appliedAt.toISOString(),
            },
          }),
        );
        if (waived) await addToOutbox(tx, tables, confirmedEvent(a!, 'waived'));
        return a!;
      });
      res.status(201).json({ applicationId: row.id, applicationNo: row.applicationNo, feeStatus: row.feeStatus });
    });

    // Bulk lookup by id, for services that need applicant details at
    // generation time (admit cards). Returns only what a card prints.
    app.post('/applications/lookup', async (req, res) => {
      const { ids } = z.object({ ids: z.array(z.uuid()).max(5_000) }).parse(req.body);
      if (ids.length === 0) return void res.json([]);
      const rows = await db
        .select({ id: applications.id, applicationNo: applications.applicationNo, name: applications.name, dob: applications.dob, photoKey: applications.photoKey })
        .from(applications)
        .where(inArray(applications.id, ids));
      res.json(rows);
    });

    // Date of birth (results: tie-break and lookup check) and phone (notifications), by roll number. Internal API.
    app.post('/applications/lookup-by-no', async (req, res) => {
      const { nos } = z.object({ nos: z.array(z.number().int()).max(10_000) }).parse(req.body);
      if (nos.length === 0) return void res.json([]);
      res.json(await db.select({ id: applications.id, applicationNo: applications.applicationNo, dob: applications.dob, phone: applications.phone }).from(applications).where(inArray(applications.applicationNo, nos)));
    });

    // Update the photo (raw image bytes). Stored in object storage; the event
    // tells admit cards to reissue a card that was already generated.
    app.post('/applications/:id/photo', express.raw({ type: ['image/*', 'application/octet-stream'], limit: '2mb' }), async (req, res) => {
      const id = z.uuid().parse(req.params.id);
      const body = req.body as Buffer;
      if (!Buffer.isBuffer(body) || body.length === 0) throw new HttpError(400, 'send the image bytes');
      const key = `photos/${id}/${createHash('sha256').update(body).digest('hex')}`;
      await storage.put('photos', key, body, req.header('content-type') ?? 'application/octet-stream');
      const updated = await db.transaction(async (tx) => {
        const [a] = await tx.update(applications).set({ photoKey: key }).where(eq(applications.id, id)).returning();
        if (!a) throw new HttpError(404, 'application not found');
        await addToOutbox(tx, tables, Events.PhotoUpdated.make({ producer: SCHEMA, aggregateId: id, payload: { applicationId: id, photoKey: key } }));
        return a;
      });
      res.json({ applicationId: updated.id, photoKey: key });
    });

    // The photo bytes (service-to-service; admit cards embed it).
    app.get('/applications/:id/photo', async (req, res) => {
      const [a] = await db.select({ photoKey: applications.photoKey }).from(applications).where(eq(applications.id, z.uuid().parse(req.params.id)));
      if (!a?.photoKey) throw new HttpError(404, 'no photo');
      res.setHeader('content-type', 'application/octet-stream');
      res.send(await storage.get('photos', a.photoKey));
    });

    app.get('/applications/:id', async (req, res) => {
      const id = z.uuid().parse(req.params.id);
      const [a] = await db.select().from(applications).where(eq(applications.id, id));
      if (!a) throw new HttpError(404, 'application not found');
      res.json(a);
    });
  },
});
