// Attendance (scenario 15). Centres go offline, so batches arrive hours late,
// twice, and out of order. Rules:
//  - the record with the newest recordedAt (the centre's clock) wins; an older
//    record arriving later never overwrites it (enforced in SQL)
//  - a candidate marked ABSENT: their sheet is flagged 'marked_absent' and is
//    not scored or normalised, whether the sheet came before or after
//  - a candidate PRESENT in shift S whose sheet says another shift: flagged
//    'shift_mismatch' (someone needs to look)
//  - a later record that clears the reason restores the sheet's previous status
import { and, eq, inArray, sql } from 'drizzle-orm';
import { clock, type Tx } from '@ph/shared';
import { latestKey, scoreSheets } from './jobs.ts';
import { attendance, sheets } from './schema.ts';

export type AttendanceRecord = { applicationNo: number; shift: number; status: 'present' | 'absent'; recordedAt: string };

export async function recordAttendance(tx: Tx, centreId: number, records: AttendanceRecord[]) {
  let applied = 0;
  for (const r of records) {
    const res = await tx.execute(sql`
      insert into ${attendance} (application_no, shift, centre_id, status, recorded_at, received_at)
      values (${r.applicationNo}, ${r.shift}, ${centreId}, ${r.status}, ${new Date(r.recordedAt)}, ${clock.now()})
      on conflict (application_no) do update
         set shift = excluded.shift, centre_id = excluded.centre_id, status = excluded.status,
             recorded_at = excluded.recorded_at, received_at = excluded.received_at
       where ${attendance}.recorded_at < excluded.recorded_at`);
    applied += res.rowCount ?? 0;
  }
  const changed = await applyFlags(tx, [...new Set(records.map((r) => r.applicationNo))]);
  return { received: records.length, applied, ignoredAsOlderOrDuplicate: records.length - applied, ...changed };
}

/** Bring the sheets of these candidates in line with their current attendance. */
export async function applyFlags(tx: Tx, applicationNos: number[]) {
  if (applicationNos.length === 0) return { flagged: 0, restored: 0 };
  const att = new Map((await tx.select().from(attendance).where(inArray(attendance.applicationNo, applicationNos))).map((a) => [a.applicationNo, a]));
  const rows = await tx.select().from(sheets).where(inArray(sheets.applicationNo, applicationNos));
  let flagged = 0;
  let restored = 0;
  const now = clock.now();
  for (const s of rows) {
    if (s.status === 'corrupt' || s.applicationNo === null) continue;
    const a = att.get(s.applicationNo);
    if (!a) continue; // no attendance yet: nothing to decide
    const reason = a.status === 'absent' ? 'marked_absent' : s.shift !== a.shift ? 'shift_mismatch' : null;
    if (reason && (s.status !== 'flagged' || s.flagReason !== reason)) {
      await tx
        .update(sheets)
        .set({ status: 'flagged', flagReason: reason, flaggedAt: now, statusBeforeFlag: s.status === 'flagged' ? s.statusBeforeFlag : s.status })
        .where(eq(sheets.sheetId, s.sheetId));
      flagged++;
    } else if (!reason && s.status === 'flagged') {
      const back = (s.statusBeforeFlag ?? 'read') as 'read' | 'resolved' | 'needs_review';
      const [row] = await tx
        .update(sheets)
        .set({ status: back, flagReason: null, flaggedAt: null, statusBeforeFlag: null })
        .where(and(eq(sheets.sheetId, s.sheetId), eq(sheets.status, 'flagged')))
        .returning();
      if (row && (back === 'read' || back === 'resolved') && row.shift) {
        const key = await latestKey(tx, row.shift);
        if (key) await scoreSheets(tx, [row], key);
      }
      restored++;
    }
  }
  return { flagged, restored };
}
