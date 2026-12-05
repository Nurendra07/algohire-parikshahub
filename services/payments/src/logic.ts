// Payment rules (invariant 1: an applicant is charged the fee once; an
// upheld objection is refunded exactly once).
//
// Rule 1: a callback is only a HINT. The gateway's status query is the truth.
// Rule 2: at most one open attempt per charge (partial unique index). A retry
//         first resolves the open attempt instead of starting a second charge.
// Rule 3: applySuccess() locks the attempt, then the charge. The first
//         success marks the charge paid and emits payments.succeeded, once.
//         Any later success for an already-paid charge is a duplicate
//         capture, refunded exactly once (refunds UNIQUE per attempt).
import { randomUUID } from 'node:crypto';
import { and, eq, gt, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { addToOutbox, clock, Events, getTraceId, HttpError, runWithTrace, type ServiceContext, type Tx } from '@ph/shared';
import type { GatewayClient } from './gateway.ts';
import { attempts, charges, refunds, SCHEMA } from './schema.ts';

const OPEN = ['initiated', 'pending'] as const;
/** An order the gateway has never heard of after this long never reached it. */
const NOT_FOUND_GRACE_MS = 60_000;
/** Do not re-ask the gateway about the same attempt more often than this. */
const RECHECK_MS = 5_000;
/**
 * Late audit: a 'failed' attempt is re-checked for this long, at a slow
 * rate. It catches money captured after the status query said 'failed' even
 * if the callback was lost too (what a real settlement report would show).
 */
const FAILED_AUDIT_WINDOW_MS = 48 * 3600_000;
const FAILED_RECHECK_MS = 60_000;

export type Purpose = 'exam_fee' | 'objection';

export function isUniqueViolation(err: unknown): boolean {
  for (let e: any = err; e; e = e.cause) if (e.code === '23505') return true;
  return false;
}

export function makePayments(ctx: ServiceContext, gw: GatewayClient) {
  const { db, log, tables } = ctx;

  async function findCharge(applicationId: string, purpose: Purpose, reference: string) {
    const [c] = await db
      .select()
      .from(charges)
      .where(and(eq(charges.applicationId, applicationId), eq(charges.purpose, purpose), eq(charges.reference, reference)));
    return c;
  }

  async function openAttempt(chargeId: string) {
    const [a] = await db
      .select()
      .from(attempts)
      .where(and(eq(attempts.chargeId, chargeId), inArray(attempts.status, [...OPEN])));
    return a;
  }

  /** Candidate presses "Pay". Safe to call any number of times. */
  async function startPayment(applicationId: string, purpose: Purpose, reference = '') {
    let charge = await findCharge(applicationId, purpose, reference);
    if (!charge) throw new HttpError(409, 'no charge for this application yet; try again shortly');
    if (charge.status !== 'due') return { status: charge.status, chargeId: charge.id };

    // A previous attempt may have timed out. Find out what happened first.
    const open = await openAttempt(charge.id);
    if (open) {
      await reconcileAttempt(open.id, { force: true }).catch((err) =>
        log.warn({ err, attemptId: open.id }, 'could not reach gateway to resolve open attempt'),
      );
      charge = (await findCharge(applicationId, purpose, reference))!;
      if (charge.status !== 'due') return { status: charge.status, chargeId: charge.id };
      const still = await openAttempt(charge.id);
      if (still) return { status: 'pending' as const, chargeId: charge.id, attemptId: still.id };
    }

    const attemptId = randomUUID();
    const now = clock.now();
    try {
      await db.insert(attempts).values({
        id: attemptId,
        chargeId: charge.id,
        amountPaise: charge.amountPaise,
        status: 'initiated',
        createdAt: now,
        updatedAt: now,
        traceId: getTraceId() ?? null,
      });
    } catch (err) {
      // Another request opened an attempt a moment ago. Don't start a second charge.
      if (isUniqueViolation(err)) {
        const other = await openAttempt(charge.id);
        return { status: 'pending' as const, chargeId: charge.id, attemptId: other?.id };
      }
      throw err;
    }

    try {
      await gw.createOrder(attemptId, charge.amountPaise);
      await db
        .update(attempts)
        .set({ status: 'pending', updatedAt: clock.now() })
        .where(and(eq(attempts.id, attemptId), eq(attempts.status, 'initiated')));
    } catch (err) {
      // Timeout or error: the charge MAY have happened. Leave it 'initiated';
      // the reconciler asks the gateway's status query.
      log.warn({ err: String(err), attemptId }, 'gateway createOrder failed or timed out; outcome unknown');
    }
    return { status: 'pending' as const, chargeId: charge.id, attemptId };
  }

  /** Ask the gateway's status query about one attempt and apply the answer. */
  async function reconcileAttempt(attemptId: string, opts: { force?: boolean } = {}) {
    const [a] = await db.select().from(attempts).where(eq(attempts.id, attemptId));
    if (!a || a.status === 'succeeded') return;
    if (!opts.force && a.lastCheckedAt && clock.nowMs() - a.lastCheckedAt.getTime() < RECHECK_MS) return;

    const st = await gw.getStatus(a.id);
    if (st.status === 'succeeded') return applySuccess(a.id, st.txnId);

    const now = clock.now();
    const neverArrived = st.status === 'not_found' && now.getTime() - a.createdAt.getTime() > NOT_FOUND_GRACE_MS;
    if ((st.status === 'failed' || neverArrived) && a.status !== 'failed') {
      await db
        .update(attempts)
        .set({ status: 'failed', updatedAt: now, lastCheckedAt: now })
        .where(and(eq(attempts.id, a.id), inArray(attempts.status, [...OPEN])));
    } else {
      await db.update(attempts).set({ lastCheckedAt: now }).where(eq(attempts.id, a.id));
    }
  }

  /** The gateway confirmed money was captured for this attempt. */
  async function applySuccess(attemptId: string, txnId: string) {
    // Re-join the trace of the request that started this attempt (the callback or
    // the reconciler that confirms it is a different request).
    const [pre] = await db.select({ traceId: attempts.traceId }).from(attempts).where(eq(attempts.id, attemptId));
    if (pre?.traceId) return runWithTrace(pre.traceId, () => applySuccessTx(attemptId, txnId));
    return applySuccessTx(attemptId, txnId);
  }

  async function applySuccessTx(attemptId: string, txnId: string) {
    await db.transaction(async (tx) => {
      const [a] = await tx.select().from(attempts).where(eq(attempts.id, attemptId)).for('update');
      if (!a || a.status === 'succeeded') return; // duplicate or late confirmation: no-op
      const [c] = await tx.select().from(charges).where(eq(charges.id, a.chargeId)).for('update');
      if (!c) throw new Error(`charge ${a.chargeId} missing`);
      const now = clock.now();

      // Even an attempt we marked 'failed' moves to succeeded: the status query is the truth.
      await tx.update(attempts).set({ status: 'succeeded', gatewayTxnId: txnId, updatedAt: now, lastCheckedAt: now }).where(eq(attempts.id, a.id));

      if (c.status === 'due') {
        await tx.update(charges).set({ status: 'paid', paidAttemptId: a.id, updatedAt: now }).where(eq(charges.id, c.id));
        await addToOutbox(
          tx,
          tables,
          Events.PaymentSucceeded.make({
            producer: SCHEMA,
            aggregateId: c.applicationId,
            payload: {
              chargeId: c.id,
              applicationId: c.applicationId,
              purpose: c.purpose,
              reference: c.reference,
              amountPaise: a.amountPaise,
              attemptId: a.id,
              gatewayTxnId: txnId,
            },
          }),
        );
        log.info({ applicationId: c.applicationId, attemptId: a.id }, 'charge paid');
        return;
      }

      // The charge was already paid (or waived): this capture is extra money.
      await requestRefund(tx, { chargeId: c.id, attemptId: a.id, txnId, amountPaise: a.amountPaise, reason: 'duplicate_capture' });
      log.warn({ applicationId: c.applicationId, attemptId: a.id }, 'duplicate capture; refunding');
    });
  }

  /** Record a refund once per captured attempt and announce it. */
  async function requestRefund(
    tx: Tx,
    r: { chargeId: string; attemptId: string; txnId: string; amountPaise: number; reason: 'duplicate_capture' | 'objection_upheld' },
  ) {
    const refundId = randomUUID();
    const inserted = await tx
      .insert(refunds)
      .values({ id: refundId, chargeId: r.chargeId, attemptId: r.attemptId, amountPaise: r.amountPaise, reason: r.reason, status: 'requested', createdAt: clock.now() })
      .onConflictDoNothing()
      .returning({ id: refunds.id });
    if (inserted.length === 0) return; // already refunded or requested: exactly once
    await addToOutbox(
      tx,
      tables,
      Events.RefundRequested.make({
        producer: SCHEMA,
        aggregateId: r.chargeId,
        payload: { refundId, chargeId: r.chargeId, attemptId: r.attemptId, gatewayTxnId: r.txnId, amountPaise: r.amountPaise, reason: r.reason },
      }),
    );
  }

  /** Consumer of payments.refund_requested: actually return the money. */
  async function executeRefund(tx: Tx, refundId: string, txnId: string) {
    const [r] = await tx.select().from(refunds).where(eq(refunds.id, refundId)).for('update');
    if (!r || r.status === 'completed') return;
    // Idempotent at the gateway on refundId, so a retry after a crash is safe.
    const { gatewayRefundId } = await gw.refund(r.id, txnId, r.amountPaise);
    const [c] = await tx.select().from(charges).where(eq(charges.id, r.chargeId));
    await tx.update(refunds).set({ status: 'completed', gatewayRefundId, completedAt: clock.now() }).where(eq(refunds.id, r.id));
    await addToOutbox(
      tx,
      tables,
      Events.PaymentRefunded.make({
        producer: SCHEMA,
        aggregateId: r.chargeId,
        payload: {
          refundId: r.id,
          chargeId: r.chargeId,
          applicationId: c!.applicationId,
          purpose: c!.purpose,
          reference: c!.reference,
          amountPaise: r.amountPaise,
          reason: r.reason,
        },
      }),
    );
  }

  /**
   * Background pass: resolve every attempt whose outcome is still unknown,
   * plus the slow late audit of recently failed attempts.
   * `auditNow` re-checks all recent failed attempts immediately (tests, ops).
   */
  async function reconcileOpenAttempts(opts: { auditNow?: boolean } = {}) {
    const now = clock.nowMs();
    const open = await db
      .select({ id: attempts.id })
      .from(attempts)
      .where(
        and(
          inArray(attempts.status, [...OPEN]),
          or(isNull(attempts.lastCheckedAt), lt(attempts.lastCheckedAt, new Date(now - RECHECK_MS))),
        ),
      )
      .limit(200);
    const failed = await db
      .select({ id: attempts.id })
      .from(attempts)
      .where(
        and(
          eq(attempts.status, 'failed'),
          gt(attempts.createdAt, new Date(now - FAILED_AUDIT_WINDOW_MS)),
          opts.auditNow
            ? sql`true`
            : or(isNull(attempts.lastCheckedAt), lt(attempts.lastCheckedAt, new Date(now - FAILED_RECHECK_MS))),
        ),
      )
      .limit(200);
    for (const a of [...open, ...failed]) {
      await reconcileAttempt(a.id, { force: true }).catch((err) =>
        log.warn({ err: String(err), attemptId: a.id }, 'reconcile failed'),
      );
    }
    return { open: open.length, audited: failed.length };
  }

  return { startPayment, reconcileAttempt, applySuccess, executeRefund, reconcileOpenAttempts, requestRefund };
}
