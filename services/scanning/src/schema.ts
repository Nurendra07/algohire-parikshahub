import { bigint, index, integer, jsonb, pgSchema, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { messagingTables } from '@ph/shared/tables';

export const SCHEMA = 'scanning';
const s = pgSchema(SCHEMA);

export const { outbox, inbox } = messagingTables(SCHEMA);

export type ManifestEntry = { sheetId: string; length: number; sha256: string };

/** One resumable upload of a batch from a hub. */
export const uploads = s.table(
  'uploads',
  {
    id: uuid('id').primaryKey(),
    hubId: text('hub_id').notNull(),
    batchId: text('batch_id').notNull(),
    batchSha256: text('batch_sha256').notNull(),
    totalBytes: integer('total_bytes').notNull(),
    manifest: jsonb('manifest').$type<ManifestEntry[]>().notNull(),
    /** Bytes stored so far: the hub resumes from here. */
    receivedBytes: integer('received_bytes').notNull().default(0),
    status: text('status', { enum: ['receiving', 'received', 'ingested', 'failed'] }).notNull(),
    ingestResult: jsonb('ingest_result'),
    error: text('error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    ingestedAt: timestamp('ingested_at', { withTimezone: true }),
  },
  (t) => [index('uploads_batch_sha').on(t.batchSha256)],
);

/** Stored chunks of an upload, keyed by their byte offset (idempotent replays). */
export const uploadParts = s.table(
  'upload_parts',
  {
    uploadId: uuid('upload_id').notNull().references(() => uploads.id),
    offset: integer('offset').notNull(),
    length: integer('length').notNull(),
    sha256: text('sha256').notNull(),
    objectKey: text('object_key').notNull(),
  },
  (t) => [primaryKey({ columns: [t.uploadId, t.offset] })],
);

/**
 * Every answer sheet ever received, once. The barcode is the primary key:
 * however many times a sheet is uploaded, it exists here once (invariant 4).
 */
export const sheets = s.table('sheets', {
  sheetId: text('sheet_id').primaryKey(),
  sha256: text('sha256').notNull(),
  applicationNo: bigint('application_no', { mode: 'number' }),
  shift: integer('shift'),
  status: text('status', { enum: ['read', 'needs_review', 'corrupt'] }).notNull(),
  marks: text('marks'),
  imageKey: text('image_key').notNull(),
  firstUploadId: uuid('first_upload_id').notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
});

/** Same barcode, DIFFERENT content: never overwrite. Flag it for a person. */
export const sheetConflicts = s.table(
  'sheet_conflicts',
  {
    sheetId: text('sheet_id').notNull(),
    sha256: text('sha256').notNull(),
    uploadId: uuid('upload_id').notNull(),
    imageKey: text('image_key').notNull(),
    detectedAt: timestamp('detected_at', { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.sheetId, t.sha256] })],
);
