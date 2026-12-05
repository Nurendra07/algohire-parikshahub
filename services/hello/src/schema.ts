import { pgSchema, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { messagingTables } from '@ph/shared/tables';

export const SCHEMA = 'hello';
const s = pgSchema(SCHEMA);

export const { outbox, inbox } = messagingTables(SCHEMA);

export const pings = s.table('pings', {
  id: uuid('id').primaryKey(),
  message: text('message').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
});

/** Written by the consumer when it receives hello.pinged. */
export const pongs = s.table('pongs', {
  pingId: uuid('ping_id').primaryKey(),
  traceId: text('trace_id').notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
});
