import { describe, expect, it } from 'vitest';
import { explainChange, normaliseC, reviseKey, scoreSheet, stats, type Key } from './scoring.ts';

const key = (answers: string, dropped: number[] = []): Key =>
  [...answers].map((a, i) => ({ accept: [a], dropped: dropped.includes(i + 1) }));

describe('marking rules (+1 / -0.25 / 0, dropped = +1 for all, several correct answers)', () => {
  it('scores correct, wrong and blank', () => {
    const s = scoreSheet('AB-D', key('ACCD'));
    expect(s.outcome).toBe('CWBC');
    expect(s.rawQ / 4).toBe(1 - 0.25 + 0 + 1);
    expect([s.correct, s.wrong, s.blank]).toEqual([2, 1, 1]);
  });

  it('gives everyone the mark for a dropped question: right, wrong or blank', () => {
    const k = key('AAAA', [2]);
    expect(scoreSheet('AAAA', k).rawQ / 4).toBe(4);
    expect(scoreSheet('ABAA', k).rawQ / 4).toBe(4); // was wrong -> +1
    expect(scoreSheet('A-AA', k).rawQ / 4).toBe(4); // was blank -> +1
  });

  it('accepts any of several correct answers', () => {
    const k: Key = [{ accept: ['A', 'C'], dropped: false }];
    expect(scoreSheet('A', k).rawQ).toBe(4);
    expect(scoreSheet('C', k).rawQ).toBe(4);
    expect(scoreSheet('B', k).rawQ).toBe(-1);
  });

  it('refuses to score an unreadable mark (it needs human review)', () => {
    expect(() => scoreSheet('A?', key('AB'))).toThrow(/review/);
  });
});

describe('normalisation formula', () => {
  it("matches the brief's worked example: raw 70, shift 60/10, overall 65/12 -> 77.00", () => {
    expect(normaliseC(70 * 4, { n: 1, mean: 60, sd: 10 }, { n: 1, mean: 65, sd: 12 })).toBe(7700);
  });

  it('rounds to 2 decimal places', () => {
    expect(normaliseC(61 * 4, { n: 1, mean: 60, sd: 3 }, { n: 1, mean: 50, sd: 10 })).toBe(5333); // 53.333.. -> 53.33
  });

  it('a shift where everyone scored the same gets the overall mean (no division by zero)', () => {
    expect(normaliseC(40, { n: 5, mean: 10, sd: 0 }, { n: 9, mean: 42.5, sd: 7 })).toBe(4250);
  });

  it('computes mean and population SD', () => {
    const s = stats([0, 8, 16].map((x) => x)); // raw 0, 2, 4
    expect(s.mean).toBe(2);
    expect(s.sd).toBeCloseTo(Math.sqrt(8 / 3));
  });
});

describe('revised key and the explanation a candidate sees', () => {
  it('explains exactly the questions whose outcome changed, and the deltas add up', () => {
    const v1 = key('ABCDABCDAB');
    const v2 = reviseKey(v1, [{ q: 1, accept: ['B'] }, { q: 2, accept: ['A', 'B'] }, { q: 3, accept: ['D'] }], [10]);
    const marks = 'BBC-ABCDAA'; // q1 wrong->right, q2 right->right, q3 right->wrong, q10 wrong->dropped
    const before = scoreSheet(marks, v1).rawQ / 4;
    const after = scoreSheet(marks, v2).rawQ / 4;
    const e = explainChange(marks, v1, v2);
    expect(e.questions.map((q) => q.q)).toEqual([1, 3, 10]);
    expect(e.rawChange).toBe(after - before);
    expect(e.questions.find((q) => q.q === 10)!.why).toMatch(/dropped/);
  });
});
