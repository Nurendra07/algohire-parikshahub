import { bigint, integer, jsonb, pgSchema, primaryKey, serial, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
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
  /** sha256 over the merit list (rank, roll no, marks, trace) as published: proves a rebuild matches. */
  meritHash: text('merit_hash'),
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

/** Recruiting departments. Each fills `posts` seats from the merit list, in id order. */
export const departments = s.table('departments', {
  id: integer('id').primaryKey(),
  name: text('name').notNull(),
  posts: integer('posts').notNull(),
  webhookUrl: text('webhook_url').notNull(),
  /** Shared secret for the HMAC signature (demo: derived; production: per department). */
  secret: text('secret').notNull(),
  /** Last sequence number sent (gap-free per department). */
  lastSeq: integer('last_seq').notNull().default(0),
});

/** Who each department selected in each revision. */
export const selections = s.table(
  'selections',
  {
    revision: integer('revision').notNull(),
    departmentId: integer('department_id').notNull(),
    applicationNo: bigint('application_no', { mode: 'number' }).notNull(),
    rank: integer('rank').notNull(),
  },
  (t) => [primaryKey({ columns: [t.revision, t.departmentId, t.applicationNo] })],
);

/**
 * Department notifications: an outbox per department. UNIQUE(department,
 * revision): each department is told about a revision once; `seq` lets the
 * department detect a gap. Delivery retries with back-off (platform clock)
 * for up to 7 days.
 */
export const deptNotifications = s.table(
  'dept_notifications',
  {
    id: uuid('id').primaryKey(),
    departmentId: integer('department_id').notNull(),
    revision: integer('revision').notNull(),
    seq: integer('seq').notNull(),
    body: jsonb('body').notNull(),
    status: text('status', { enum: ['pending', 'delivered', 'gave_up'] }).notNull(),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull(),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('dept_once_per_revision').on(t.departmentId, t.revision), uniqueIndex('dept_seq').on(t.departmentId, t.seq)],
);
