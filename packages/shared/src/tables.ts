// Messaging tables that every service has in its OWN schema.
// Kept in a separate entry point (@ph/shared/tables) so drizzle-kit can load
// service schemas without pulling in Redis/Express.
import { sql } from 'drizzle-orm';
import { bigserial, index, integer, jsonb, pgSchema, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export function messagingTables(schemaName: string) {
  const s = pgSchema(schemaName);

  /**
   * Transactional outbox: written in the SAME transaction as the state
   * change, so state and announced events can never disagree. The relay
   * publishes unpublished rows to Redis and stamps published_at.
   */
  const outbox = s.table(
    'outbox',
    {
      seq: bigserial('seq', { mode: 'number' }).primaryKey(),
      eventId: uuid('event_id').notNull().unique(),
      stream: text('stream').notNull(),
      type: text('type').notNull(),
      version: integer('version').notNull(),
      envelope: jsonb('envelope').notNull(),
      createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
      publishedAt: timestamp('published_at', { withTimezone: true }),
    },
    (t) => [index('outbox_unpublished_idx').on(t.seq).where(sql`${t.publishedAt} is null`)],
  );

  /**
   * Inbox: one row per (consumer, event) processed. Inserted in the same
   * transaction as the handler's writes, so a redelivered event is a no-op.
   */
  const inbox = s.table(
    'inbox',
    {
      consumer: text('consumer').notNull(),
      eventId: uuid('event_id').notNull(),
      eventType: text('event_type').notNull(),
      processedAt: timestamp('processed_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [primaryKey({ columns: [t.consumer, t.eventId] })],
  );

  return { outbox, inbox };
}

export type MessagingTables = ReturnType<typeof messagingTables>;
