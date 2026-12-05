import { sql } from 'drizzle-orm';
import { bigint, boolean, date, index, integer, pgSchema, primaryKey, serial, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { messagingTables } from '@ph/shared/tables';

export const SCHEMA = 'allocation';
const s = pgSchema(SCHEMA);

export const { outbox, inbox } = messagingTables(SCHEMA);

/** Exam centres (master data owned by allocation). */
export const centres = s.table('centres', {
  id: integer('id').primaryKey(),
  district: integer('district').notNull(),
  name: text('name').notNull(),
  seatsPerShift: integer('seats_per_shift').notNull(),
  groundFloorSeats: integer('ground_floor_seats').notNull(),
  status: text('status', { enum: ['active', 'cancelled'] }).notNull().default('active'),
});

/**
 * Every physical seat, per shift, exists as a row. Overfilling a centre is
 * impossible: an assignment points at a seat row, and a seat can be used
 * only once per run (see `assignments`).
 */
export const seats = s.table(
  'seats',
  {
    id: serial('id').primaryKey(),
    centreId: integer('centre_id').notNull().references(() => centres.id),
    shift: integer('shift').notNull(), // 1..3
    seatNo: integer('seat_no').notNull(),
    groundFloor: boolean('ground_floor').notNull(),
  },
  (t) => [uniqueIndex('seats_unique').on(t.centreId, t.shift, t.seatNo)],
);

/** Local copy of confirmed applicants (built from applications.confirmed). */
export const candidates = s.table('candidates', {
  applicationId: uuid('application_id').primaryKey(),
  applicationNo: bigint('application_no', { mode: 'number' }).notNull(),
  appliedAt: timestamp('applied_at', { withTimezone: true, precision: 3 }).notNull(),
  dob: date('dob').notNull(),
  district1: integer('district_1').notNull(),
  district2: integer('district_2').notNull(),
  district3: integer('district_3').notNull(),
  needsGroundFloor: boolean('needs_ground_floor').notNull(),
  needsScribe: boolean('needs_scribe').notNull(),
});

/** One allocation run. At most one run is `current` (the published one). */
export const runs = s.table(
  'runs',
  {
    id: uuid('id').primaryKey(),
    status: text('status', { enum: ['queued', 'running', 'completed', 'failed'] }).notNull(),
    publish: boolean('publish').notNull(),
    isCurrent: boolean('is_current').notNull().default(false),
    inputHash: text('input_hash'),
    resultHash: text('result_hash'),
    candidates: integer('candidates'),
    allocated: integer('allocated'),
    unallocated: integer('unallocated'),
    outsidePreference: integer('outside_preference'),
    attempts: integer('attempts').notNull().default(0),
    durationMs: integer('duration_ms'),
    error: text('error'),
    /** Amendment runs (a centre cancelled): the run this one copies, and why. */
    amendsRunId: uuid('amends_run_id'),
    cancelledCentreId: integer('cancelled_centre_id'),
    reason: text('reason'),
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('runs_one_current').on(t.isCurrent).where(sql`${t.isCurrent}`)],
);

/**
 * The result of a run. Primary key (run, seat): a seat is used at most once.
 * Unique (run, application, role): a candidate holds exactly one seat (and a
 * scribe, if needed, exactly one more).
 */
export const assignments = s.table(
  'assignments',
  {
    runId: uuid('run_id').notNull().references(() => runs.id),
    seatId: integer('seat_id').notNull().references(() => seats.id),
    applicationId: uuid('application_id').notNull(),
    role: text('role', { enum: ['candidate', 'scribe'] }).notNull(),
    /** 1..3 = which district preference was met; 0 = outside all three. */
    prefRank: integer('pref_rank').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.seatId] }),
    uniqueIndex('assignments_one_seat_per_role').on(t.runId, t.applicationId, t.role),
  ],
);

export const unallocated = s.table(
  'unallocated',
  {
    runId: uuid('run_id').notNull().references(() => runs.id),
    applicationId: uuid('application_id').notNull(),
    reason: text('reason').notNull(),
  },
  (t) => [primaryKey({ columns: [t.runId, t.applicationId] }), index('unallocated_run').on(t.runId)],
);

/** Every seat change made by an amendment, with its reason (audit trail). */
export const seatMoves = s.table(
  'seat_moves',
  {
    runId: uuid('run_id').notNull(),
    applicationId: uuid('application_id').notNull(),
    role: text('role', { enum: ['candidate', 'scribe'] }).notNull(),
    fromSeatId: integer('from_seat_id').notNull(),
    toSeatId: integer('to_seat_id'),
    reason: text('reason').notNull(),
  },
  (t) => [primaryKey({ columns: [t.runId, t.applicationId, t.role] })],
);
