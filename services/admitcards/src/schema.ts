import { sql } from 'drizzle-orm';
import { bigint, date, index, integer, pgSchema, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { messagingTables } from '@ph/shared/tables';

export const SCHEMA = 'admitcards';
const s = pgSchema(SCHEMA);

export const { outbox, inbox } = messagingTables(SCHEMA);

/** Small key/value store, e.g. the currently published allocation run. */
export const settings = s.table('settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
});

/** One release of admit cards (bulk run). */
export const cardRuns = s.table('card_runs', {
  id: uuid('id').primaryKey(),
  allocationRunId: uuid('allocation_run_id').notNull(),
  status: text('status', { enum: ['planning', 'generating', 'completed'] }).notNull(),
  afterApplicationId: uuid('after_application_id'),
  centreId: integer('centre_id'),
  limitN: integer('limit_n'),
  total: integer('total'),
  chunks: integer('chunks'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  plannedAt: timestamp('planned_at', { withTimezone: true }),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  durationMs: integer('duration_ms'),
});

/**
 * One row per admit card version. What a card prints is snapshotted here.
 *  - UNIQUE(application, version): a version is generated once.
 *  - UNIQUE(application) WHERE status <> 'invalid': at most ONE valid card per
 *    candidate at any moment (invariant 8: the replaced one is invalid).
 */
export const cards = s.table(
  'cards',
  {
    id: uuid('id').primaryKey(),
    applicationId: uuid('application_id').notNull(),
    version: integer('version').notNull(),
    cardRunId: uuid('card_run_id').notNull(),
    allocationRunId: uuid('allocation_run_id').notNull(),
    chunkNo: integer('chunk_no').notNull(),
    /** Lower = more urgent. Bulk cards 10, reissues 1. */
    priority: integer('priority').notNull().default(10),
    status: text('status', { enum: ['queued', 'ready', 'invalid'] }).notNull(),
    applicationNo: bigint('application_no', { mode: 'number' }).notNull(),
    name: text('name').notNull(),
    dob: date('dob').notNull(),
    photoKey: text('photo_key'),
    centreId: integer('centre_id').notNull(),
    centreName: text('centre_name').notNull(),
    district: integer('district').notNull(),
    shift: integer('shift').notNull(),
    seatNo: integer('seat_no').notNull(),
    objectKey: text('object_key'),
    sha256: text('sha256'),
    queuedAt: timestamp('queued_at', { withTimezone: true }).notNull(),
    generatedAt: timestamp('generated_at', { withTimezone: true }),
    invalidatedAt: timestamp('invalidated_at', { withTimezone: true }),
    invalidReason: text('invalid_reason'),
  },
  (t) => [
    uniqueIndex('cards_version_once').on(t.applicationId, t.version),
    uniqueIndex('cards_one_valid').on(t.applicationId).where(sql`${t.status} <> 'invalid'`),
    index('cards_chunk').on(t.cardRunId, t.chunkNo, t.status),
  ],
);
