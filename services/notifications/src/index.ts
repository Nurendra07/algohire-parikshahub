// Notifications service: tell every candidate their result is out, through at
// least one channel, never twice on the same channel (invariant 9).
//
//  POST /admin/campaigns {revision}  plan: recipients by reference (results API),
//                                    phones (applications API); one SMS delivery
//                                    each, sent by worker-notify at <= 100/s
//  POST /webhooks/:channel           vendor delivery receipts
//  fallback loop (every 2 s)         an SMS with no receipt after the timeout
//                                    -> one WhatsApp delivery (UNIQUE per channel)
//  completion                        everyone delivered on some channel, or the
//                                    WhatsApp timeout passed too (-> unreached, reported)
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { and, eq, inArray, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import { clock, createQueue, env, envInt, every, Events, HttpError, runService, streamFor } from '@ph/shared';
import { QUEUES } from './send.ts';
import { alerts, campaigns, deliveries, inbox, outbox, SCHEMA } from './schema.ts';

const tables = { outbox, inbox };
const RESULTS = env('RESULTS_URL');
const APPLICATIONS = env('APPLICATIONS_URL');
const queues = { sms: createQueue<{ deliveryId: string }>(QUEUES.sms, env('REDIS_URL')), whatsapp: createQueue<{ deliveryId: string }>(QUEUES.whatsapp, env('REDIS_URL')) };

async function getJson<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(60_000) });
  if (!r.ok) throw new Error(`${init?.method ?? 'GET'} ${url} -> ${r.status}`);
  return (await r.json()) as T;
}

const NOTICE_TIMEOUT_MS = envInt('NOTICE_RECEIPT_TIMEOUT_MS', 600_000);

await runService({
  name: SCHEMA,
  tables,
  migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  subscribe: [streamFor('allocation'), streamFor('scanning')],
  handlers: () => ({
    // A sheet image that cannot be read: tell the controller and the hub to rescan it.
    [Events.SheetReceived.type]: async (tx, e) => {
      if (!Events.SheetReceived.is(e) || e.payload.status !== 'corrupt') return;
      const p = e.payload;
      await tx
        .insert(alerts)
        .values({
          id: randomUUID(),
          key: `corrupt-sheet:${p.sheetId}`,
          kind: 'corrupt_sheet',
          severity: 'warning',
          audience: 'controller,hub',
          message: `Sheet ${p.sheetId} in upload ${p.uploadId.slice(0, 8)} could not be read. It was recorded, nothing behind it was blocked; please rescan it.`,
          detail: { sheetId: p.sheetId, uploadId: p.uploadId, imageKey: p.imageKey },
          createdAt: clock.now(),
        })
        .onConflictDoNothing();
    },
    // A seat moved (centre cancelled): tell that candidate once. One campaign per
    // amendment run; the delivery ledger is UNIQUE per candidate and channel.
    [Events.SeatChanged.type]: async (tx, e) => {
      if (!Events.SeatChanged.is(e)) return;
      const p = e.payload;
      const messageKey = `centre-change-${p.runId}`;
      await tx
        .insert(campaigns)
        .values({ id: randomUUID(), revision: 0, messageKey, text: `ParikshaHub: your exam centre changed (${p.reason}). Download your new admit card; the old one is no longer valid. Ref ${messageKey}`, status: 'sending', receiptTimeoutMs: NOTICE_TIMEOUT_MS, recipients: 0, createdAt: clock.now() })
        .onConflictDoNothing();
      const [c] = await tx.select().from(campaigns).where(eq(campaigns.messageKey, messageKey));
      const [phone] = await getJson<{ phone: string }[]>(`${APPLICATIONS}/applications/lookup-by-no`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ nos: [p.applicationNo] }),
      });
      if (!phone) return;
      const [d] = await tx
        .insert(deliveries)
        .values({ id: randomUUID(), campaignId: c!.id, applicationNo: p.applicationNo, phone: phone.phone, channel: 'sms', status: 'queued', queuedAt: clock.now() })
        .onConflictDoNothing()
        .returning();
      if (!d) return; // already notified for this change
      await tx.update(campaigns).set({ recipients: sql`${campaigns.recipients} + 1`, status: 'sending' }).where(eq(campaigns.id, c!.id));
      await queues.sms.add('send', { deliveryId: d.id }, { jobId: d.id, attempts: 10, backoff: { type: 'exponential', delay: 1_000 } });
    },
  }),
  background: ({ db, log, redis }) => [
    // Dead-letter watcher: messages that kept failing must reach a person, not sit silently.
    every(15_000, log, 'dead-letter watcher', async () => {
      const found: { kind: 'dead_letter_events' | 'dead_letter_jobs'; name: string; n: number }[] = [];
      for (let cursor = '0'; ; ) {
        const [next, keys] = await redis.scan(cursor, 'MATCH', 'dlq:*', 'COUNT', 200);
        for (const k of keys) found.push({ kind: 'dead_letter_events', name: k, n: await redis.xlen(k) });
        cursor = next;
        if (cursor === '0') break;
      }
      for (let cursor = '0'; ; ) {
        const [next, keys] = await redis.scan(cursor, 'MATCH', 'bull:*-dlq:wait', 'COUNT', 200);
        for (const k of keys) found.push({ kind: 'dead_letter_jobs', name: k.slice(5, -5), n: await redis.llen(k) });
        cursor = next;
        if (cursor === '0') break;
      }
      for (const f of found.filter((x) => x.n > 0)) {
        // One alert per new high-water mark of each dead-letter queue.
        await db
          .insert(alerts)
          .values({
            id: randomUUID(),
            key: `${f.kind}:${f.name}:${f.n}`,
            kind: f.kind,
            severity: 'critical',
            audience: 'controller',
            message: `${f.n} message(s) in dead-letter ${f.kind === 'dead_letter_events' ? 'stream' : 'queue'} ${f.name}. They were set aside so the rest kept flowing; inspect and replay them.`,
            detail: { queue: f.name, count: f.n },
            createdAt: clock.now(),
          })
          .onConflictDoNothing();
      }
    }),
    every(2_000, log, 'fallback + completion', async () => {
      const active = await db.select().from(campaigns).where(eq(campaigns.status, 'sending'));
      for (const c of active) {
        const now = clock.nowMs();
        // SMS sent but never confirmed within the timeout: reach them on WhatsApp (once).
        const silent = await db
          .select()
          .from(deliveries)
          .where(and(eq(deliveries.campaignId, c.id), eq(deliveries.channel, 'sms'), eq(deliveries.status, 'sent'), lt(deliveries.sentAt, new Date(now - c.receiptTimeoutMs))))
          .limit(5_000);
        if (silent.length) {
          const rows = silent.map((d) => ({ id: randomUUID(), campaignId: c.id, applicationNo: d.applicationNo, phone: d.phone, channel: 'whatsapp' as const, status: 'queued' as const, queuedAt: clock.now() }));
          const inserted = await db.insert(deliveries).values(rows).onConflictDoNothing().returning({ id: deliveries.id });
          for (const r of inserted) await queues.whatsapp.add('send', { deliveryId: r.id }, { jobId: r.id, attempts: 10, backoff: { type: 'exponential', delay: 1_000 } });
          if (inserted.length) log.info({ campaign: c.id, fallbacks: inserted.length }, 'SMS not confirmed in time: falling back to WhatsApp');
        }
        // Done when every recipient is delivered somewhere, or all fallbacks are past their timeout.
        const [st] = (await db.execute(sql`
          select count(distinct application_no) filter (where status = 'delivered')::int as reached,
                 count(distinct application_no)::int as contactable,
                 count(*) filter (where status = 'queued')::int as queued,
                 count(*) filter (where channel = 'sms' and status = 'sent')::int as sms_waiting,
                 count(*) filter (where channel = 'whatsapp' and status = 'sent' and sent_at > ${new Date(now - 3 * c.receiptTimeoutMs)})::int as wa_waiting
            from ${deliveries} where campaign_id = ${c.id}`)).rows as { reached: number; contactable: number; queued: number; sms_waiting: number; wa_waiting: number }[];
        const reached = st!.reached;
        // Everyone with a phone reached (people without one are already counted as unreached).
        if (reached === st!.contactable || (st!.queued === 0 && st!.wa_waiting === 0 && st!.sms_waiting === 0)) {
          await db
            .update(campaigns)
            .set({ status: 'completed', reached, unreached: (c.recipients ?? 0) - reached, completedAt: clock.now() })
            .where(and(eq(campaigns.id, c.id), eq(campaigns.status, 'sending')));
          log.info({ campaign: c.id, recipients: c.recipients, reached }, 'campaign completed');
        }
      }
    }),
  ],
  routes: (app, { db, log }) => {
    app.post('/admin/campaigns', async (req, res) => {
      const b = z
        .object({ revision: z.number().int(), limit: z.number().int().positive().optional(), receiptTimeoutMs: z.number().int().min(1_000).default(600_000) })
        .parse(req.body);
      const id = randomUUID();
      const messageKey = `result-revision-${b.revision}${b.limit ? `-first-${b.limit}` : ''}-${id.slice(0, 8)}`;
      const text = `ParikshaHub: your result (revision ${b.revision}) is published. Check it with your roll number and date of birth. Ref ${messageKey}`;
      await db.insert(campaigns).values({ id, revision: b.revision, messageKey, text, status: 'planning', limitN: b.limit, receiptTimeoutMs: b.receiptTimeoutMs, createdAt: clock.now() });

      // Recipients by reference, then phones; one SMS delivery per candidate.
      // A ranked roll number with no applicant record (so no phone) is still a
      // recipient: it is counted, and ends up in the campaign's "unreached"
      // figure instead of being skipped silently.
      let total = 0;
      let withoutContact = 0;
      for (let after: number | null = null; ; ) {
        const want: number = b.limit ? Math.min(5_000, b.limit - total) : 5_000;
        if (want <= 0) break;
        const qs: URLSearchParams = new URLSearchParams({ limit: String(want), ...(after !== null ? { after: String(after) } : {}) });
        const page: { items: { applicationNo: number }[]; next: number | null } = await getJson(`${RESULTS}/admin/publications/${b.revision}/entries?${qs}`);
        if (page.items.length === 0) break;
        const phones = await getJson<{ applicationNo: number; phone: string }[]>(`${APPLICATIONS}/applications/lookup-by-no`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ nos: page.items.map((i) => i.applicationNo) }),
        });
        const rows = phones.map((p) => ({ id: randomUUID(), campaignId: id, applicationNo: p.applicationNo, phone: p.phone, channel: 'sms' as const, status: 'queued' as const, queuedAt: clock.now() }));
        withoutContact += page.items.length - rows.length;
        total += page.items.length - rows.length;
        if (rows.length) {
          const inserted = await db.insert(deliveries).values(rows).onConflictDoNothing().returning({ id: deliveries.id });
          await queues.sms.queue.addBulk(inserted.map((r) => ({ name: 'send', data: { deliveryId: r.id, traceId: id }, opts: { jobId: r.id, attempts: 10, backoff: { type: 'exponential', delay: 1_000 } } })));
          total += inserted.length;
        }
        if (!page.next) break;
        after = page.next;
      }
      await db.update(campaigns).set({ status: 'sending', recipients: total }).where(eq(campaigns.id, id));
      log.info({ campaign: id, recipients: total, withoutContact }, 'campaign planned');
      if (withoutContact) log.warn({ campaign: id, withoutContact }, 'ranked roll numbers with no applicant record: counted as unreached');
      res.status(202).json({ campaignId: id, messageKey, text, recipients: total, withoutContact });
    });

    // ----- operator alerts -----
    app.get('/admin/alerts', async (req, res) => {
      const q = z.object({ audience: z.string().optional(), open: z.coerce.boolean().optional() }).parse(req.query);
      const rows = await db.select().from(alerts).orderBy(sql`${alerts.createdAt} desc`).limit(200);
      res.json(rows.filter((a) => (!q.audience || a.audience.split(',').includes(q.audience)) && (!q.open || !a.ackedAt)));
    });
    app.post('/admin/alerts/:id/ack', async (req, res) => {
      const { by } = z.object({ by: z.string().min(1) }).parse(req.body);
      const [a] = await db.update(alerts).set({ ackedAt: clock.now(), ackedBy: by }).where(eq(alerts.id, z.uuid().parse(req.params.id))).returning();
      if (!a) throw new HttpError(404, 'alert not found');
      res.json(a);
    });

    app.get('/admin/campaigns', async (req, res) => {
      const { messageKey } = z.object({ messageKey: z.string().optional() }).parse(req.query);
      res.json(await db.select().from(campaigns).where(messageKey ? eq(campaigns.messageKey, messageKey) : undefined).limit(50));
    });

    app.get('/admin/campaigns/:id', async (req, res) => {
      const id = z.uuid().parse(req.params.id);
      const [c] = await db.select().from(campaigns).where(eq(campaigns.id, id));
      if (!c) throw new HttpError(404, 'campaign not found');
      const counts = await db.select({ channel: deliveries.channel, status: deliveries.status, n: sql<number>`count(*)::int` }).from(deliveries).where(eq(deliveries.campaignId, id)).groupBy(deliveries.channel, deliveries.status);
      res.json({ ...c, deliveries: counts });
    });

    // Vendor delivery receipts (late, maybe duplicated; applied once).
    app.post('/webhooks/:channel', async (req, res) => {
      const channel = z.enum(['sms', 'whatsapp']).parse(req.params.channel);
      const { clientRef } = z.object({ clientRef: z.uuid(), status: z.literal('delivered') }).parse(req.body);
      await db
        .update(deliveries)
        .set({ status: 'delivered', deliveredAt: clock.now() })
        .where(and(eq(deliveries.id, clientRef), eq(deliveries.channel, channel), inArray(deliveries.status, ['queued', 'sent'])));
      res.json({ ok: true });
    });

    /** Invariant 9: every candidate reached on >= 1 channel; never twice on one channel. */
    app.get('/admin/invariants', async (req, res) => {
      const { campaignId } = z.object({ campaignId: z.uuid().optional() }).parse(req.query);
      const done = await db.select().from(campaigns).where(campaignId ? eq(campaigns.id, campaignId) : eq(campaigns.status, 'completed'));
      const twice = await db.execute(sql`select campaign_id, application_no, channel from ${deliveries} group by 1, 2, 3 having count(*) > 1 limit 50`);
      const unreached = [];
      for (const c of done.filter((x) => x.status === 'completed')) {
        const rows = await db.execute(sql`
          select application_no from ${deliveries} where campaign_id = ${c.id}
           group by application_no having bool_or(status = 'delivered') = false limit 50`);
        if (rows.rows.length) unreached.push({ campaignId: c.id, sample: rows.rows });
      }
      res.json({ ok: twice.rows.length === 0 && unreached.length === 0, invariant9: { sentTwiceOnOneChannel: twice.rows, unreachedAfterAllChannels: unreached } });
    });
  },
});
