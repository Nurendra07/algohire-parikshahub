// Outstanding level: "every job and event can be traced across services from a
// single ID". One x-trace-id is followed through HTTP calls, outbox events,
// consumer groups and BullMQ jobs, across services and workers.
import { Redis } from 'ioredis';
import { afterAll, describe, expect, it } from 'vitest';
import { readTrace } from '@ph/shared';
import { newApplicant, rng, sleep, waitFor } from './helpers.ts';

const APPS = process.env.APPLICATIONS_URL;
const PAY = process.env.PAYMENTS_URL;
const CARDS = process.env.ADMITCARDS_URL;

async function post(url: string, body: unknown, traceId: string) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-trace-id': traceId }, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as any };
}

describe.skipIf(!APPS || !PAY || !CARDS)('tracing: one id across services, events and jobs', () => {
  const redis = new Redis(process.env.REDIS_URL!);
  afterAll(() => redis.disconnect());

  it("a candidate's application and payment: every hop shares the trace id", async () => {
    const T = `trace-candidate-${Date.now()}`;
    const a = (await post(`${APPS}/applications`, newApplicant(), T)).body;
    await waitFor('charge opened', async () => (await fetch(`${PAY}/payments/applications/${a.applicationId}`)).status === 200, 30_000);
    await post(`${PAY}/payments`, { applicationId: a.applicationId }, T);
    const spans = await waitFor('allocation handled the confirmation', async () => {
      const s = await readTrace(redis, T);
      return s.some((x) => x.service === 'allocation' && x.kind === 'event.handled') ? s : null;
    }, 60_000);
    const seen = new Set(spans.map((s) => `${s.service}:${s.kind}:${s.name.split(' ')[0]}`));
    for (const want of [
      'applications:http:POST',
      'applications:event.published:applications.submitted',
      'payments:event.handled:applications.submitted',
      'payments:http:POST',
      'payments:event.published:payments.succeeded',
      'applications:event.handled:payments.succeeded',
      'applications:event.published:applications.confirmed',
      'allocation:event.handled:applications.confirmed',
    ]) {
      expect(seen, `missing span ${want}`).toContain(want);
    }
  }, 120_000);

  it('a bulk admit-card release: the HTTP call, the plan job and its chunk jobs share one id', async () => {
    const T = `trace-cards-${Date.now()}`;
    const r = (await post(`${CARDS}/admin/card-runs`, { afterApplicationId: rng(77).uuid(), limit: 600 }, T)).body;
    await waitFor('card run completed', async () => ((await (await fetch(`${CARDS}/admin/card-runs/${r.cardRunId}`)).json()) as any).status === 'completed', 300_000);
    await sleep(1_500);
    const spans = await readTrace(redis, T);
    const kinds = spans.map((s) => `${s.service}:${s.kind}:${s.name}`);
    expect(kinds).toContain('admitcards:http:POST /admin/card-runs -> 202');
    expect(kinds.filter((k) => k === 'worker:admitcards:job.done:admitcards/plan').length).toBeGreaterThanOrEqual(1);
    expect(kinds.filter((k) => k === 'worker:admitcards:job.done:admitcards/chunk').length).toBeGreaterThanOrEqual(3); // 600 cards = 3 chunks
    expect(kinds.some((k) => k.startsWith('admitcards:event.published:admitcards.run_completed'))).toBe(true);
  }, 400_000);
});
