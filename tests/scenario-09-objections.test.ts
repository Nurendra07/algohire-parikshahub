// Scenario 9: "12,000 objections are filed and paid for. Upheld ones are
// refunded exactly once." (Invariant 1, second half.)
import { describe, expect, it } from 'vitest';
import { api, rng, waitFor } from './helpers.ts';

const SCORE = process.env.SCORING_URL;
const PAY = process.env.PAYMENTS_URL;
const ALLOC = process.env.ALLOCATION_URL;
const APPS = process.env.APPLICATIONS_URL;
const GW = process.env.SIM_GATEWAY_URL;
const N = Number(process.env.OBJECTIONS ?? 12_000);

/** Run `fn` over items with at most `limit` in flight. */
async function pool<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}

describe.skipIf(!SCORE || !PAY || !ALLOC || !APPS || !GW)('scenario 9: objections paid, upheld ones refunded exactly once', () => {
  it(`${N} objections: every upheld fee refunded once, rejected ones never`, async () => {
    await api(GW, '/admin/reset', {});
    const completedUpheld = async () =>
      ((await api(PAY, '/admin/refunds/summary')).body as any[]).filter((r) => r.reason === 'objection_upheld' && r.status === 'completed').reduce((n, r) => n + r.n, 0);
    const refundsBefore = await completedUpheld();

    // 1. N real applicants (a seed-chosen window of the published allocation).
    const runs = (await api(ALLOC, '/allocation/runs')).body as any[];
    const current = runs.find((r) => r.isCurrent);
    expect(current).toBeTruthy();
    const ids: string[] = [];
    for (let after = rng(9).uuid(); ids.length < N; ) {
      const page = (await api(ALLOC, `/allocation/runs/${current.id}/assignments?after=${after}&limit=5000`)).body;
      if (page.items.length === 0) break;
      ids.push(...page.items.map((a: any) => a.applicationId));
      after = page.items[page.items.length - 1].applicationId;
    }
    const people: { id: string; applicationNo: number }[] = [];
    for (let i = 0; i < Math.min(N, ids.length); i += 5_000) {
      people.push(...((await api(APPS, '/applications/lookup', { ids: ids.slice(i, Math.min(i + 5_000, N)) })).body as any[]).map((p) => ({ id: p.id, applicationNo: p.applicationNo })));
    }
    expect(people.length).toBe(N);

    // 2. Four live questions of shift 1; each candidate objects to one of them.
    const key = ((await api(SCORE, '/keys/1')).body as any[]).at(-1);
    const live = key.key.map((k: any, i: number) => ({ q: i + 1, ...k })).filter((k: any) => !k.dropped);
    const r = rng(90);
    const qs = [0, 1, 2, 3].map(() => live[r.int(0, live.length - 1)].q as number);
    const uniqueQs = [...new Set(qs)];
    while (uniqueQs.length < 4) uniqueQs.push(live.find((k: any) => !uniqueQs.includes(k.q)).q);
    const [up1, up2, rej1, rej2] = uniqueQs as [number, number, number, number];

    const filed = await pool(people, 40, async (p) => {
      const q = uniqueQs[p.applicationNo % 4]!;
      const res = (await api(SCORE, '/objections', { applicationId: p.id, applicationNo: p.applicationNo, shift: 1, question: q, proposed: ['A', 'C'], reason: 'Two options are correct' })).body;
      return { ...p, q, objectionId: res.objectionId as string, fresh: !res.duplicate };
    });
    expect(filed.every((f) => f.fresh)).toBe(true);

    // 3. Pay every objection fee (the charge appears once payments has the event).
    await pool(filed, 40, async (f) => {
      await waitFor(`charge for ${f.objectionId}`, async () => {
        const res = await api(PAY, '/payments', { applicationId: f.id, purpose: 'objection', reference: f.objectionId });
        return res.status !== 409;
      }, 120_000);
    });
    await waitFor('all objections filed (paid)', async () => {
      const st = await pool(filed.filter((_, i) => i % 200 === 0), 20, async (f) => (await api(SCORE, `/objections/${f.objectionId}`)).body.status);
      return st.every((s) => s === 'filed');
    }, 600_000);
    // Make sure every one is filed before deciding.
    const notFiled = (await pool(filed, 40, async (f) => (await api(SCORE, `/objections/${f.objectionId}`)).body.status)).filter((s) => s !== 'filed');
    expect(notFiled).toEqual([]);

    // 4. Experts decide. One decision is sent TWICE on purpose.
    for (const q of [up1, up2]) await api(SCORE, '/objections/decisions', { shift: 1, question: q, upheld: true });
    await api(SCORE, '/objections/decisions', { shift: 1, question: up1, upheld: true }); // repeat
    for (const q of [rej1, rej2]) await api(SCORE, '/objections/decisions', { shift: 1, question: q, upheld: false });

    // 5. Every upheld fee refunded exactly once; rejected ones never.
    const upheld = filed.filter((f) => f.q === up1 || f.q === up2);
    const rejected = filed.filter((f) => f.q === rej1 || f.q === rej2);
    await waitFor('every upheld refund completed', async () => (await completedUpheld()) - refundsBefore >= upheld.length, 600_000);
    const charge = async (f: { id: string; objectionId: string }) => (await api(PAY, `/payments/applications/${f.id}`)).body.charges.find((c: any) => c.reference === f.objectionId);
    const up = await pool(upheld, 40, charge);
    expect(up.filter((c) => c.refunds.length === 1 && c.refunds[0].reason === 'objection_upheld' && c.refunds[0].status === 'completed')).toHaveLength(upheld.length);
    const rj = await pool(rejected, 40, charge);
    expect(rj.filter((c) => c.refunds.length > 0)).toHaveLength(0);

    // The gateway agrees: one refund per upheld fee.
    const txns = new Set(up.map((c) => c.attempts.find((a: any) => a.status === 'succeeded').gatewayTxnId));
    const ledger = (await api(GW, '/admin/ledger')).body;
    expect(ledger.refunds.filter((x: any) => txns.has(x.txnId))).toHaveLength(upheld.length);

    const inv = (await api(PAY, '/admin/invariants')).body;
    expect(inv.invariant1.objectionRefundedTwice).toEqual([]);
    expect(inv.ok).toBe(true);
    console.log(`objections: ${filed.length} filed and paid; ${upheld.length} upheld and refunded once; ${rejected.length} rejected`);
  }, 1_800_000);
});
