// Payments service: owns all money: exam fees, objection fees, refunds.
//
//  applications.submitted     -> open a charge (due, or waived when fee is 0)
//  POST /payments             -> start (or resume) paying a charge
//  POST /webhooks/gateway     -> callback hint -> status query -> apply
//  background reconciler      -> resolves attempts whose outcome is unknown
//  payments.refund_requested  -> call the gateway refund (idempotent)
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { clock, env, every, Events, HttpError, runService, streamFor, type RawBodyRequest } from '@ph/shared';
import { GatewayClient, verifySignature } from './gateway.ts';
import { makePayments } from './logic.ts';
import { attempts, charges, inbox, outbox, refunds, SCHEMA } from './schema.ts';

const tables = { outbox, inbox };
const gw = new GatewayClient(env('GATEWAY_URL'), env('GATEWAY_CALLBACK_URL'));
const WEBHOOK_SECRET = env('GATEWAY_WEBHOOK_SECRET', 'gateway_local_secret');

let payments: ReturnType<typeof makePayments>;

await runService({
  name: SCHEMA,
  tables,
  migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  subscribe: [streamFor('applications'), streamFor(SCHEMA), streamFor('scoring')],
  handlers: (ctx) => {
    payments ??= makePayments(ctx, gw);
    return {
    [Events.ApplicationSubmitted.type]: async (tx, e) => {
      if (!Events.ApplicationSubmitted.is(e)) return;
      const now = clock.now();
      await tx
        .insert(charges)
        .values({
          id: randomUUID(),
          applicationId: e.payload.applicationId,
          purpose: 'exam_fee',
          reference: '',
          amountPaise: e.payload.feeAmountPaise,
          status: e.payload.feeAmountPaise === 0 ? 'waived' : 'due',
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing();
    },
    // An objection needs its Rs 100 fee: open a charge referencing it.
    [Events.ObjectionRaised.type]: async (tx, e) => {
      if (!Events.ObjectionRaised.is(e)) return;
      const now = clock.now();
      await tx
        .insert(charges)
        .values({ id: randomUUID(), applicationId: e.payload.applicationId, purpose: 'objection', reference: e.payload.objectionId, amountPaise: e.payload.amountPaise, status: 'due', createdAt: now, updatedAt: now })
        .onConflictDoNothing();
    },
    // Upheld objection: refund the captured fee, exactly once (refunds are UNIQUE per attempt).
    [Events.ObjectionUpheld.type]: async (tx, e) => {
      if (!Events.ObjectionUpheld.is(e)) return;
      const [c] = await tx
        .select()
        .from(charges)
        .where(and(eq(charges.applicationId, e.payload.applicationId), eq(charges.purpose, 'objection'), eq(charges.reference, e.payload.objectionId)))
        .for('update');
      if (!c || c.status !== 'paid' || !c.paidAttemptId) return; // never paid: nothing to refund
      const [a] = await tx.select().from(attempts).where(eq(attempts.id, c.paidAttemptId));
      await payments.requestRefund(tx, { chargeId: c.id, attemptId: a!.id, txnId: a!.gatewayTxnId!, amountPaise: c.amountPaise, reason: 'objection_upheld' });
    },
    [Events.RefundRequested.type]: async (tx, e) => {
      if (!Events.RefundRequested.is(e)) return;
      await payments.executeRefund(tx, e.payload.refundId, e.payload.gatewayTxnId);
    },
    };
  },
  background: (ctx) => {
    payments ??= makePayments(ctx, gw);
    return [every(2_000, ctx.log, 'reconciler', async () => void (await payments.reconcileOpenAttempts()))];
  },
  routes: (app, { db }) => {
    app.post('/payments', async (req, res) => {
      const { applicationId, purpose, reference } = z
        .object({ applicationId: z.uuid(), purpose: z.enum(['exam_fee', 'objection']).default('exam_fee'), reference: z.string().default('') })
        .parse(req.body);
      const result = await payments.startPayment(applicationId, purpose, reference);
      res.status(result.status === 'pending' ? 202 : 200).json(result);
    });

    app.get('/payments/applications/:applicationId', async (req, res) => {
      const applicationId = z.uuid().parse(req.params.applicationId);
      const cs = await db.select().from(charges).where(eq(charges.applicationId, applicationId));
      if (cs.length === 0) throw new HttpError(404, 'no charges for this application');
      const out = [];
      for (const c of cs) {
        out.push({
          ...c,
          attempts: await db.select().from(attempts).where(eq(attempts.chargeId, c.id)),
          refunds: await db.select().from(refunds).where(eq(refunds.chargeId, c.id)),
        });
      }
      res.json({ applicationId, charges: out });
    });

    // Gateway callback. Signed; treated only as a hint to ask the status query.
    app.post('/webhooks/gateway', async (req, res) => {
      const raw = (req as RawBodyRequest).rawBody ?? '';
      if (!verifySignature(WEBHOOK_SECRET, raw, req.header('x-signature'))) throw new HttpError(401, 'bad signature');
      const { orderId } = z.object({ orderId: z.uuid() }).parse(req.body);
      try {
        await payments.reconcileAttempt(orderId, { force: true });
        res.json({ ok: true });
      } catch (err) {
        // Gateway status unavailable: ask the gateway to retry the callback.
        res.status(503).json({ error: 'status query unavailable; retry' });
      }
    });

    // Run a reconcile pass now (used by tests and the scenario runner).
    app.post('/admin/reconcile', async (req, res) => {
      const { auditNow } = z.object({ auditNow: z.boolean().default(false) }).parse(req.body ?? {});
      res.json(await payments.reconcileOpenAttempts({ auditNow }));
    });

    // Refunds by reason and status (operators; the scenario 9 test waits on it).
    app.get('/admin/refunds/summary', async (_req, res) => {
      res.json(await db.select({ reason: refunds.reason, status: refunds.status, n: sql<number>`count(*)::int` }).from(refunds).groupBy(refunds.reason, refunds.status));
    });

    // Invariant 1 check, read from this service's own data.
    app.get('/admin/invariants', async (_req, res) => {
      const overCharged = await db.execute(sql`
        select c.id as charge_id, c.application_id,
               count(a.id) filter (where a.status = 'succeeded') as captures,
               (select count(*) from ${refunds} r where r.charge_id = c.id and r.reason = 'duplicate_capture') as dup_refunds
          from ${charges} c left join ${attempts} a on a.charge_id = c.id
         group by c.id
        having count(a.id) filter (where a.status = 'succeeded')
             - (select count(*) from ${refunds} r where r.charge_id = c.id and r.reason = 'duplicate_capture') > 1`);
      const paidWithoutCapture = await db.execute(sql`
        select c.id from ${charges} c
          left join ${attempts} a on a.id = c.paid_attempt_id
         where c.status = 'paid' and (a.id is null or a.status <> 'succeeded')`);
      const refundedTwice = await db.execute(sql`select charge_id from ${refunds} group by charge_id, reason having count(*) > 1 and reason = 'objection_upheld'`);
      const pendingRefunds = await db.select({ n: sql<number>`count(*)::int` }).from(refunds).where(and(eq(refunds.status, 'requested')));
      res.json({
        ok: overCharged.rows.length === 0 && paidWithoutCapture.rows.length === 0 && refundedTwice.rows.length === 0,
        invariant1: { chargedMoreThanOnce: overCharged.rows, paidWithoutCapture: paidWithoutCapture.rows, objectionRefundedTwice: refundedTwice.rows },
        refundsInFlight: pendingRefunds[0]?.n ?? 0,
      });
    });
  },
});
