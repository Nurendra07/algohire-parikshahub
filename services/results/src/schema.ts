import { bigint, integer, jsonb, pgSchema, primaryKey, serial, text, timestamp } from 'drizzle-orm/pg-core';
import { messagingTables } from '@ph/shared/tables';

export const SCHEMA = 'results';
const s = pgSchema(SCHEMA);

export const { outbox, inbox } = messagingTables(SCHEMA);

/**
 * Every publication is a NUMBERED revision with a reason (invariant 7). A
 * published result is never edited: a correction is a new revision.
 */
export const revisions = s.table('revisions', {
  revision: serial('revision').primaryKey(),
  normVersion: integer('norm_version').notNull(),
  publishAt: timestamp('publish_at', { withTimezone: true }).notNull(),
  reason: text('reason').notNull(),
  status: text('status', { enum: ['building', 'ready', 'failed'] }).notNull(),
  /** The readiness gate as it was when the revision was requested (invariant 6). */
  gate: jsonb('gate').notNull(),
  entries: integer('entries'),
  changedFromPrevious: integer('changed_from_previous'),
  duplicateRollNumbers: integer('duplicate_roll_numbers'),
  error: text('error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  readyAt: timestamp('ready_at', { withTimezone: true }),
});

/** The merit list of one revision. Source of truth for the Redis read model. */
export const entries = s.table(
  'entries',
  {
    revision: integer('revision').notNull(),
    applicationNo: bigint('application_no', { mode: 'number' }).notNull(),
    rank: integer('rank').notNull(),
    normalisedC: integer('normalised_c').notNull(),
    rawQ: integer('raw_q').notNull(),
    wrong: integer('wrong').notNull(),
    shift: integer('shift').notNull(),
    sheetId: text('sheet_id').notNull(),
    keyVersion: integer('key_version').notNull(),
    normVersion: integer('norm_version').notNull(),
    /** sha256(applicationNo|dob): lookups need both, and no DOB is stored here. */
    dobHash: text('dob_hash').notNull(),
    prevRevision: integer('prev_revision'),
    prevRank: integer('prev_rank'),
    prevNormalisedC: integer('prev_normalised_c'),
  },
  (t) => [primaryKey({ columns: [t.revision, t.applicationNo] })],
);
