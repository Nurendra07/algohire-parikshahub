import { sql } from 'drizzle-orm';
import { integer, pgSchema, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { messagingTables } from '@ph/shared/tables';

export const SCHEMA = 'payments';
const s = pgSchema(SCHEMA);

export const { outbox, inbox } = messagingTables(SCHEMA);

/**
 * What an applicant owes: one row per (application, purpose, reference).
 * The UNIQUE constraint is invariant 1 at the database level: there is only
 * one exam-fee charge per applicant, so it can only become 'paid' once.
 */
export const charges = s.table(
  'charges',
  {
    id: uuid('id').primaryKey(),
    applicationId: uuid('application_id').notNull(),
    purpose: text('purpose', { enum: ['exam_fee', 'objection'] }).notNull(),
    reference: text('reference').notNull().default(''), // '' for exam fee
    amountPaise: integer('amount_paise').notNull(),
    status: text('status', { enum: ['due', 'paid', 'waived'] }).notNull(),
    paidAttemptId: uuid('paid_attempt_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => [uniqueIndex('charges_one_per_purpose').on(t.applicationId, t.purpose, t.reference)],
);

/**
 * One try at the gateway. Its id is the gateway order id.
 * At most ONE open attempt (initiated/pending) per charge, enforced by a
 * partial unique index, so a retry can't start a second charge while the
 * first one's outcome is unknown.
 */
export const attempts = s.table(
  'attempts',
  {
    id: uuid('id').primaryKey(),
    chargeId: uuid('charge_id').notNull().references(() => charges.id),
    amountPaise: integer('amount_paise').notNull(),
    status: text('status', { enum: ['initiated', 'pending', 'succeeded', 'failed'] }).notNull(),
    gatewayTxnId: text('gateway_txn_id').unique(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
    lastCheckedAt: timestamp('last_checked_at', { withTimezone: true }),
    /** The trace of the request that started this attempt. The confirmation arrives later
     *  (callback, reconciler), so it re-joins this trace instead of starting a new one. */
    traceId: text('trace_id'),
  },
  (t) => [
    uniqueIndex('attempts_one_open_per_charge')
      .on(t.chargeId)
      .where(sql`${t.status} in ('initiated', 'pending')`),
  ],
);

/**
 * Money going back. UNIQUE(attempt_id): a captured payment is refunded at
 * most once, whatever the reason and however many times it is requested.
 */
export const refunds = s.table('refunds', {
  id: uuid('id').primaryKey(),
  chargeId: uuid('charge_id').notNull().references(() => charges.id),
  attemptId: uuid('attempt_id').notNull().unique().references(() => attempts.id),
  amountPaise: integer('amount_paise').notNull(),
  reason: text('reason', { enum: ['duplicate_capture', 'objection_upheld'] }).notNull(),
  status: text('status', { enum: ['requested', 'completed'] }).notNull(),
  gatewayRefundId: text('gateway_refund_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
});
