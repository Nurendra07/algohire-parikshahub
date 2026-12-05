// Pure marking rules (no DB, no clock). Brief:
//   correct +1, wrong -0.25, blank 0; a dropped question gives EVERYONE +1;
//   a question with more than one correct answer accepts any of them.
//   normalised = (raw - shift mean) / shift SD * overall SD + overall mean,
//   rounded to 2 decimal places.
//
// Arithmetic is exact: raw marks are counted in QUARTER points (integers),
// normalised marks are returned in hundredths (integers).

export const QUESTIONS = 150;

/** One question in a key: accepted options, or dropped. */
export type KeyQuestion = { accept: string[]; dropped: boolean };
export type Key = KeyQuestion[]; // index 0 = question 1

/** Per-question outcome: C correct, W wrong, B blank, D dropped (free mark). */
export type Outcome = 'C' | 'W' | 'B' | 'D';
const POINTS_Q: Record<Outcome, number> = { C: 4, W: -1, B: 0, D: 4 };

export type Score = { rawQ: number; correct: number; wrong: number; blank: number; dropped: number; outcome: string };

export function scoreSheet(marks: string, key: Key): Score {
  if (marks.length !== key.length) throw new Error(`marks have ${marks.length} answers, key has ${key.length}`);
  let rawQ = 0, correct = 0, wrong = 0, blank = 0, dropped = 0;
  let outcome = '';
  for (let i = 0; i < key.length; i++) {
    const k = key[i]!;
    const m = marks[i]!;
    let o: Outcome;
    if (k.dropped) o = 'D';
    else if (m === '-') o = 'B';
    else if (m === '?') throw new Error(`question ${i + 1} is unreadable; the sheet needs human review first`);
    else o = k.accept.includes(m) ? 'C' : 'W';
    rawQ += POINTS_Q[o];
    if (o === 'C') correct++;
    else if (o === 'W') wrong++;
    else if (o === 'B') blank++;
    else dropped++;
    outcome += o;
  }
  return { rawQ, correct, wrong, blank, dropped, outcome };
}

export type Stats = { n: number; mean: number; sd: number };

/** Mean and population standard deviation, from raw quarter-points. */
export function stats(rawQs: number[]): Stats {
  const n = rawQs.length;
  if (n === 0) return { n: 0, mean: 0, sd: 0 };
  const raws = rawQs.map((q) => q / 4);
  const mean = raws.reduce((a, b) => a + b, 0) / n;
  const variance = raws.reduce((a, r) => a + (r - mean) ** 2, 0) / n;
  return { n, mean, sd: Math.sqrt(variance) };
}

/** The brief's formula, in hundredths (2 decimal places, half away from zero). */
export function normaliseC(rawQ: number, shift: Stats, overall: Stats): number {
  const raw = rawQ / 4;
  // A shift where everyone scored the same has SD 0: everyone gets the overall mean.
  const z = shift.sd === 0 ? 0 : (raw - shift.mean) / shift.sd;
  const v = z * overall.sd + overall.mean;
  return Math.sign(v) * Math.round(Math.abs(v) * 100 + 1e-9);
}

/** Apply a revision to a key: changed answers and dropped questions (1-based). */
export function reviseKey(prev: Key, changes: { q: number; accept: string[] }[], drop: number[]): Key {
  const next = prev.map((k) => ({ accept: [...k.accept], dropped: k.dropped }));
  for (const c of changes) next[c.q - 1] = { accept: [...c.accept].sort(), dropped: false };
  for (const q of drop) next[q - 1] = { ...next[q - 1]!, dropped: true };
  return next;
}

export type QuestionChange = {
  q: number;
  mark: string;
  before: { outcome: Outcome; points: number; accepted: string[]; dropped: boolean };
  after: { outcome: Outcome; points: number; accepted: string[]; dropped: boolean };
  why: string;
};

/** Why a candidate's raw mark differs between two keys, question by question. */
export function explainChange(marks: string, before: Key, after: Key): { rawChange: number; questions: QuestionChange[] } {
  const a = scoreSheet(marks, before).outcome;
  const b = scoreSheet(marks, after).outcome;
  const questions: QuestionChange[] = [];
  let changeQ = 0;
  for (let i = 0; i < marks.length; i++) {
    if (a[i] === b[i]) continue;
    const oa = a[i] as Outcome, ob = b[i] as Outcome;
    const why = after[i]!.dropped
      ? `Question ${i + 1} was dropped: everyone gets the mark.`
      : `The answer to question ${i + 1} was revised from ${before[i]!.accept.join(' or ')} to ${after[i]!.accept.join(' or ')}; you marked ${marks[i] === '-' ? 'nothing' : marks[i]}.`;
    questions.push({
      q: i + 1,
      mark: marks[i]!,
      before: { outcome: oa, points: POINTS_Q[oa] / 4, accepted: before[i]!.accept, dropped: before[i]!.dropped },
      after: { outcome: ob, points: POINTS_Q[ob] / 4, accepted: after[i]!.accept, dropped: after[i]!.dropped },
      why,
    });
    changeQ += POINTS_Q[ob] - POINTS_Q[oa];
  }
  return { rawChange: changeQ / 4, questions };
}
