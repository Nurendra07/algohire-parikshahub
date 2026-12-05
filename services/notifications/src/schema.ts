import { bigint, index, integer, pgSchema, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { messagingTables } from '@ph/shared/tables';

export const SCHEMA = 'notifications';
const s = pgSchema(SCHEMA);

export const { outbox, inbox } = messagingTables(SCHEMA);

/** One message to many candidates, e.g. "your result (revision 3) is out". */
export const campaigns = s.table('campaigns', {
  id: uuid('id').primaryKey(),
  revision: integer('revision').notNull(),
  messageKey: text('message_key').notNull().unique(),
  text: text('text').notNull(),
  status: text('status', { enum: ['planning', 'sending', 'completed'] }).notNull(),
  limitN: integer('limit_n'),
  receiptTimeoutMs: integer('receipt_timeout_ms').notNull(),
  recipients: integer('recipients'),
  reached: integer('reached'),
  unreached: integer('unreached'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
});

/**
 * The delivery ledger. UNIQUE(campaign, candidate, channel): nobody can be
 * sent the same notification twice on the same channel (invariant 9). The row
 * id is also the vendor clientRef, so a retried send is de-duplicated by the
 * vendor too.
 */
export const deliveries = s.table(
  'deliveries',
  {
    id: uuid('id').primaryKey(),
    campaignId: uuid('campaign_id').notNull(),
    applicationNo: bigint('application_no', { mode: 'number' }).notNull(),
    phone: text('phone').notNull(),
    channel: text('channel', { enum: ['sms', 'whatsapp'] }).notNull(),
    status: text('status', { enum: ['queued', 'sent', 'delivered'] }).notNull(),
    vendorMessageId: text('vendor_message_id'),
    queuedAt: timestamp('queued_at', { withTimezone: true }).notNull(),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('deliveries_once_per_channel').on(t.campaignId, t.applicationNo, t.channel), index('deliveries_status').on(t.campaignId, t.channel, t.status)],
);
