// The scanned answer-sheet file format (our stand-in for an OMR scan).
//
// Real hubs send images and an OMR machine reads the marks. Image recognition
// is out of scope, so a "sheet image" here is a small file carrying what the
// OMR read, in a format our ingest worker parses:
//
//   PHSHEET/1\n
//   {"sheetId":"SH-1-1042","applicationNo":1042,"shift":1}\n
//   ABCD-?A...     (150 characters, one per question)
//
// Marks: A-D = the bubble filled, '-' = blank, '?' = unreadable by machine
// (smudged or double-marked). A sheet with any '?' goes to human review.
// Anything that does not parse is CORRUPT (scenario 16).
import { z } from 'zod';

export const QUESTIONS = 150;
const MAGIC = 'PHSHEET/1';

export const SheetHeader = z.object({
  sheetId: z.string().min(1).max(64),
  applicationNo: z.number().int().positive(),
  shift: z.number().int().min(1).max(3),
});
export type SheetHeader = z.infer<typeof SheetHeader>;

export type ParsedSheet =
  | { kind: 'read'; header: SheetHeader; marks: string }
  | { kind: 'needs_review'; header: SheetHeader; marks: string; unreadable: number[] }
  | { kind: 'corrupt'; reason: string };

export function encodeSheet(header: SheetHeader, marks: string): Buffer {
  return Buffer.from(`${MAGIC}\n${JSON.stringify(header)}\n${marks}`, 'utf8');
}

export function parseSheet(buf: Buffer): ParsedSheet {
  const text = buf.toString('utf8');
  const lines = text.split('\n');
  if (lines.length !== 3 || lines[0] !== MAGIC) return { kind: 'corrupt', reason: 'bad header' };
  let header: SheetHeader;
  try {
    header = SheetHeader.parse(JSON.parse(lines[1]!));
  } catch {
    return { kind: 'corrupt', reason: 'bad metadata' };
  }
  const marks = lines[2]!;
  if (marks.length !== QUESTIONS || !/^[ABCD?-]+$/.test(marks)) return { kind: 'corrupt', reason: 'bad marks' };
  const unreadable = [...marks].flatMap((m, i) => (m === '?' ? [i + 1] : []));
  return unreadable.length ? { kind: 'needs_review', header, marks, unreadable } : { kind: 'read', header, marks };
}
