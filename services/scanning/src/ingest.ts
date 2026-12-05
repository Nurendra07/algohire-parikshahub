// Ingest a fully received upload (run by the ingest WORKER).
//
// 1. Reassemble the chunks in offset order and check the batch fingerprint.
// 2. Cut the batch into sheets using the manifest, and check each sheet's
//    fingerprint.
// 3. Store each sheet image under a deterministic key
//    (sheets/<barcode>/<sha256>), so a retry overwrites and never duplicates.
// 4. Insert each sheet ONCE (barcode = primary key) and, only for sheets that
//    are new, emit scanning.sheet_received in the same transaction.
//    - same barcode, same content    -> duplicate, ignored
//    - same barcode, different content -> conflict, kept aside for a person
// A crash anywhere is safe to retry: steps 3 and 4 are idempotent.
import { createHash } from 'node:crypto';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { addManyToOutbox, clock, Events, parseSheet, type Db, type Logger, type Storage } from '@ph/shared';
import { inbox, outbox, SCHEMA, sheetConflicts, sheets, uploadParts, uploads } from './schema.ts';

export const SHEETS_BUCKET = 'sheets';
export const INGEST_QUEUE = 'ingest';
/** Which shape of scanning.sheet_received this process emits (1 = legacy, 2 = current). */
const EMIT_VERSION = Number(process.env.SHEET_EVENT_VERSION ?? 2);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

export type IngestResult = { sheets: number; new: number; duplicates: number; conflicts: number; needsReview: number; corrupt: number };

export async function ingestUpload(db: Db, storage: Storage, log: Logger, uploadId: string): Promise<IngestResult | undefined> {
  const [up] = await db.select().from(uploads).where(eq(uploads.id, uploadId));
  if (!up) throw new Error(`upload ${uploadId} not found`);
  if (up.status === 'ingested') return up.ingestResult as IngestResult;
  if (up.status !== 'received') throw new Error(`upload ${uploadId} is ${up.status}, not received`);

  const parts = await db.select().from(uploadParts).where(eq(uploadParts.uploadId, uploadId)).orderBy(asc(uploadParts.offset));
  const blob = Buffer.concat(await Promise.all(parts.map((p) => storage.get(SHEETS_BUCKET, p.objectKey))));
  if (blob.length !== up.totalBytes || sha(blob) !== up.batchSha256) {
    await db.update(uploads).set({ status: 'failed', error: 'batch fingerprint mismatch' }).where(eq(uploads.id, uploadId));
    throw new Error(`upload ${uploadId}: batch fingerprint mismatch`);
  }

  const result: IngestResult = { sheets: up.manifest.length, new: 0, duplicates: 0, conflicts: 0, needsReview: 0, corrupt: 0 };
  let offset = 0;
  const items = up.manifest.map((m) => {
    const bytes = blob.subarray(offset, offset + m.length);
    offset += m.length;
    return { m, bytes, hash: sha(bytes) };
  });

  const BATCH = 500;
  for (let i = 0; i < items.length; i += BATCH) {
    const slice = items.slice(i, i + BATCH);
    // Store images first (idempotent overwrites). If we crash after this, the retry redoes it harmlessly.
    for (let j = 0; j < slice.length; j += 25) {
      await Promise.all(slice.slice(j, j + 25).map((it) => storage.put(SHEETS_BUCKET, `sheets/${it.m.sheetId}/${it.hash}`, it.bytes, 'application/octet-stream')));
    }

    await db.transaction(async (tx) => {
      const now = clock.now();
      const rows = slice.map((it) => {
        const parsed = it.hash === it.m.sha256 ? parseSheet(it.bytes) : ({ kind: 'corrupt', reason: 'fingerprint mismatch' } as const);
        return {
          it,
          parsed,
          row: {
            sheetId: it.m.sheetId,
            sha256: it.hash,
            applicationNo: parsed.kind === 'corrupt' ? null : parsed.header.applicationNo,
            shift: parsed.kind === 'corrupt' ? null : parsed.header.shift,
            status: parsed.kind,
            marks: parsed.kind === 'corrupt' ? null : parsed.marks,
            imageKey: `sheets/${it.m.sheetId}/${it.hash}`,
            firstUploadId: uploadId,
            receivedAt: now,
          },
        };
      });
      const inserted = await tx.insert(sheets).values(rows.map((r) => r.row)).onConflictDoNothing().returning({ sheetId: sheets.sheetId });
      const fresh = new Set(inserted.map((r) => r.sheetId));

      // Sheets that already existed: same content = duplicate; different = conflict.
      const others = rows.filter((r) => !fresh.has(r.row.sheetId));
      const existing = others.length
        ? await tx.select({ sheetId: sheets.sheetId, sha256: sheets.sha256, firstUploadId: sheets.firstUploadId }).from(sheets).where(inArray(sheets.sheetId, others.map((r) => r.row.sheetId)))
        : [];
      const byId = new Map(existing.map((e) => [e.sheetId, e]));
      for (const r of others) {
        const e = byId.get(r.row.sheetId)!;
        if (e.firstUploadId === uploadId) fresh.add(r.row.sheetId); // written by an earlier attempt of THIS ingest
        else if (e.sha256 === r.row.sha256) result.duplicates++;
        else {
          result.conflicts++;
          await tx.insert(sheetConflicts).values({ sheetId: r.row.sheetId, sha256: r.row.sha256, uploadId, imageKey: r.row.imageKey, detectedAt: now }).onConflictDoNothing();
        }
      }

      const insertedNow = new Set(inserted.map((r) => r.sheetId));
      const newRows = rows.filter((r) => insertedNow.has(r.row.sheetId));
      for (const r of rows) {
        if (!fresh.has(r.row.sheetId)) continue;
        result.new++;
        if (r.parsed.kind === 'needs_review') result.needsReview++;
        if (r.parsed.kind === 'corrupt') result.corrupt++;
      }
      // Events only for rows inserted in THIS transaction (a retry never re-announces).
      await addManyToOutbox(
        tx,
        { outbox, inbox },
        newRows.map((r) => {
          const payload = {
              sheetId: r.row.sheetId,
              applicationNo: r.row.applicationNo,
              shift: r.row.shift,
              status: r.row.status,
              marks: r.row.marks,
              unreadable: r.parsed.kind === 'needs_review' ? r.parsed.unreadable : [],
              imageKey: r.row.imageKey,
              sha256: r.row.sha256,
              uploadId,
          };
          // Scenario 17: an old (legacy) worker still emits v1; the new one emits v2.
          return EMIT_VERSION === 1
            ? Events.SheetReceivedV1.make({ producer: SCHEMA, aggregateId: r.row.sheetId, payload })
            : Events.SheetReceived.make({ producer: SCHEMA, aggregateId: r.row.sheetId, payload: { ...payload, hubId: up.hubId } });
        }),
      );
    });
  }

  await db
    .update(uploads)
    .set({ status: 'ingested', ingestResult: result, ingestedAt: clock.now() })
    .where(and(eq(uploads.id, uploadId), eq(uploads.status, 'received')));
  log.info({ uploadId, ...result }, 'upload ingested');
  return result;
}
