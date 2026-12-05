import { bigint, index, integer, jsonb, pgSchema, primaryKey, serial, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { messagingTables } from '@ph/shared/tables';
import type { Key } from './scoring.ts';

export const SCHEMA = 'scoring';
const s = pgSchema(SCHEMA);

export const { outbox, inbox } = messagingTables(SCHEMA);

/** Answer keys are versioned DATA, never code. One row per (shift, version). */
export const answerKeys = s.table(
  'answer_keys',
  {
    shift: integer('shift').notNull(),
    version: integer('version').notNull(),
    status: text('status', { enum: ['provisional', 'final'] }).notNull(),
    key: jsonb('key').$type<Key>().notNull(),
    reason: text('reason').notNull(),
    publishedAt: timestamp('published_at', { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.shift, t.version] })],
);

/** Local copy of sheets (from scanning.sheet_received) plus human review results. */
export const sheets = s.table(
  'sheets',
  {
    sheetId: text('sheet_id').primaryKey(),
    applicationNo: bigint('application_no', { mode: 'number' }),
    shift: integer('shift'),
    status: text('status', { enum: ['read', 'needs_review', 'resolved', 'corrupt', 'flagged'] }).notNull(),
    /** Why a sheet is flagged and not scored: marked_absent | shift_mismatch. */
    flagReason: text('flag_reason'),
    flaggedAt: timestamp('flagged_at', { withTimezone: true }),
    /** The status to restore if a later attendance record clears the flag. */
    statusBeforeFlag: text('status_before_flag'),
    marks: text('marks'),
    unreadable: jsonb('unreadable').$type<number[]>().notNull(),
    imageKey: text('image_key').notNull(),
    sha256: text('sha256').notNull(),
    /** From scanning.sheet_received v2 ('unknown' when upcast from v1). */
    hubId: text('hub_id'),
    reviewedBy: text('reviewed_by'),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
  },
  (t) => [index('sheets_shift_status').on(t.shift, t.status), index('sheets_application').on(t.applicationNo)],
);

/**
 * PRIMARY KEY (sheet, key version): a sheet is scored at most once against
 * each key version, however many workers or retries touch it.
 */
export const scores = s.table(
  'scores',
  {
    sheetId: text('sheet_id').notNull(),
    keyVersion: integer('key_version').notNull(),
    shift: integer('shift').notNull(),
    applicationNo: bigint('application_no', { mode: 'number' }).notNull(),
    rawQ: integer('raw_q').notNull(), // raw marks x 4 (exact)
    correct: integer('correct').notNull(),
    wrong: integer('wrong').notNull(),
    blank: integer('blank').notNull(),
    dropped: integer('dropped').notNull(),
    outcome: text('outcome').notNull(), // per question: C W B D
    scoredAt: timestamp('scored_at', { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.sheetId, t.keyVersion] }), index('scores_shift_version').on(t.shift, t.keyVersion)],
);

/** A re-scoring process after a key change (a saga with recorded steps). */
export const rescoreRuns = s.table('rescore_runs', {
  id: uuid('id').primaryKey(),
  shift: integer('shift').notNull(),
  keyVersion: integer('key_version').notNull(),
  reason: text('reason').notNull(),
  /** scoring -> normalising -> completed; a failed step is retried and resumable. */
  step: text('step', { enum: ['scoring', 'normalising', 'completed'] }).notNull(),
  totalSheets: integer('total_sheets').notNull(),
  chunks: integer('chunks').notNull(),
  normVersion: integer('norm_version'),
  lastError: text('last_error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
});

/** Chunks of a re-score run: [firstSheetId, lastSheetId] in sheet-id order. */
export const rescoreChunks = s.table(
  'rescore_chunks',
  {
    runId: uuid('run_id').notNull(),
    chunkNo: integer('chunk_no').notNull(),
    firstSheetId: text('first_sheet_id').notNull(),
    lastSheetId: text('last_sheet_id').notNull(),
    status: text('status', { enum: ['pending', 'done'] }).notNull(),
    attempts: integer('attempts').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.runId, t.chunkNo] })],
);

/** Normalisation versions (also versioned data). */
export const normalisations = s.table('normalisations', {
  version: serial('version').primaryKey(),
  keyVersions: jsonb('key_versions').$type<Record<string, number>>().notNull(),
  stats: jsonb('stats').$type<{ shifts: Record<string, { n: number; mean: number; sd: number }>; overall: { n: number; mean: number; sd: number } }>().notNull(),
  reason: text('reason').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
});

/**
 * Final marks per normalisation version. Each row traces back to its sheet
 * (and so its image), its key version and its normalisation version
 * (invariant 5).
 */
export const marks = s.table(
  'marks',
  {
    normVersion: integer('norm_version').notNull(),
    sheetId: text('sheet_id').notNull(),
    applicationNo: bigint('application_no', { mode: 'number' }).notNull(),
    shift: integer('shift').notNull(),
    keyVersion: integer('key_version').notNull(),
    rawQ: integer('raw_q').notNull(),
    wrong: integer('wrong').notNull(),
    normalisedC: integer('normalised_c').notNull(), // normalised x 100 (exact)
  },
  (t) => [primaryKey({ columns: [t.normVersion, t.sheetId] }), index('marks_application').on(t.applicationNo)],
);

/**
 * Answer-key objections. One per candidate per question (UNIQUE). Status only
 * moves forward: awaiting_payment -> filed -> upheld | rejected.
 */
export const objections = s.table(
  'objections',
  {
    id: uuid('id').primaryKey(),
    applicationId: uuid('application_id').notNull(),
    applicationNo: bigint('application_no', { mode: 'number' }).notNull(),
    shift: integer('shift').notNull(),
    question: integer('question').notNull(),
    proposed: jsonb('proposed').$type<string[]>().notNull(),
    reason: text('reason').notNull(),
    status: text('status', { enum: ['awaiting_payment', 'filed', 'upheld', 'rejected'] }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    paidAt: timestamp('paid_at', { withTimezone: true }),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('objections_once_per_question').on(t.applicationNo, t.shift, t.question), index('objections_question').on(t.shift, t.question, t.status)],
);

/**
 * Attendance as recorded AT THE CENTRE. Centres go offline, so records arrive
 * hours late and out of order: the newest recordedAt (the centre's clock)
 * wins, never the arrival order. One current record per candidate.
 */
export const attendance = s.table('attendance', {
  applicationNo: bigint('application_no', { mode: 'number' }).primaryKey(),
  shift: integer('shift').notNull(),
  centreId: integer('centre_id').notNull(),
  status: text('status', { enum: ['present', 'absent'] }).notNull(),
  recordedAt: timestamp('recorded_at', { withTimezone: true, precision: 3 }).notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
});
