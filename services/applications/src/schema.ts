import { bigserial, boolean, date, integer, pgSchema, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { messagingTables } from '@ph/shared/tables';

export const SCHEMA = 'applications';
const s = pgSchema(SCHEMA);

export const { outbox, inbox } = messagingTables(SCHEMA);

export const applications = s.table('applications', {
  id: uuid('id').primaryKey(),
  /** Human-facing application number; also the final merit tie-breaker. */
  applicationNo: bigserial('application_no', { mode: 'number' }).notNull().unique(),
  name: text('name').notNull(),
  dob: date('dob').notNull(),
  email: text('email').notNull(),
  phone: text('phone').notNull(),
  category: text('category').notNull(),
  waiverEligible: boolean('waiver_eligible').notNull(),
  district1: integer('district_1').notNull(),
  district2: integer('district_2').notNull(),
  district3: integer('district_3').notNull(),
  needsGroundFloor: boolean('needs_ground_floor').notNull(),
  needsScribe: boolean('needs_scribe').notNull(),
  photoKey: text('photo_key'),
  appliedAt: timestamp('applied_at', { withTimezone: true }).notNull(),
  /** due -> paid | waived. Only ever moves forward. */
  feeStatus: text('fee_status', { enum: ['due', 'paid', 'waived'] }).notNull(),
  confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
});
