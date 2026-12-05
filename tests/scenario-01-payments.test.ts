// Scenario 1: "An applicant pays. The gateway times out, then sends the
// success callback twice, one of them an hour late."
// Plus the failure cases around it. Invariant 1: no applicant is charged the
// exam fee more than once.
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { api, newApplicant, sleep, urls, waitFor } from './helpers.ts';

const ready = urls.applications && urls.payments && urls.simGateway && process.env.PG_ADMIN_URL;

describe.skipIf(!ready)('scenario 1: payments under gateway failures', () => {
  let admin: pg.Client;
  beforeAll(async () => {
    admin = new pg.Client({ connectionString: process.env.PG_ADMIN_URL });
    await admin.connect();
  });
  afterAll(async () => {
    await api(urls.simGateway, '/admin/reset', {});
    await admin?.end();
  });
  beforeEach(async () => {
    await api(urls.simGateway, '/admin/reset', {});
  });

  async function applyAndWaitForCharge(overrides = {}) {
    const { body } = await api(urls.applications, '/applications', newApplicant(overrides));
    const applicationId = body.applicationId as string;
    await waitFor('charge opened by payments', async () => (await api(urls.payments, `/payments/applications/${applicationId}`)).status === 200);
    return applicationId;
  }
  const payState = async (id: string) => (await api(urls.payments, `/payments/applications/${id}`)).body.charges[0];
  const application = async (id: string) => (await api(urls.applications, `/applications/${id}`)).body;
  const count = async (q: string, p: unknown[]) => Number((await admin.query(q, p)).rows[0].n);

  async function expectInvariantsHold() {
    const { body } = await api(urls.payments, '/admin/invariants');
    expect(body.invariant1).toMatchObject({ chargedMoreThanOnce: [], paidWithoutCapture: [] });
  }

  it('timeout + duplicate callback + one callback an hour late: charged once, confirmed once', async () => {
    await api(urls.simGateway, '/admin/faults', { createDelayMs: 4_000, duplicateCallbacks: 1, holdLastCallback: true });
    const id = await applyAndWaitForCharge();

    // The gateway takes 4s to answer; payments gives up after 3s: outcome unknown.
    const first = await api(urls.payments, '/payments', { applicationId: id });
    expect(first.status).toBe(202);

    // The candidate presses Pay again while it's unresolved: no second charge.
    await api(urls.payments, '/payments', { applicationId: id });

    await waitFor('application confirmed', async () => (await application(id)).feeStatus === 'paid');

    // "An hour later" the held duplicate callback arrives.
    const released = await api(urls.simGateway, '/admin/release-held', {});
    expect(released.body.released).toBeGreaterThanOrEqual(1);
    await sleep(1_000);

    const charge = await payState(id);
    expect(charge.status).toBe('paid');
    expect(charge.attempts).toHaveLength(1);
    expect(charge.attempts[0].status).toBe('succeeded');
    expect(charge.refunds).toHaveLength(0);
    expect(await count(`select count(*) as n from payments.outbox where type = 'payments.succeeded' and envelope->>'aggregateId' = $1`, [id])).toBe(1);
    expect(await count(`select count(*) as n from applications.outbox where type = 'applications.confirmed' and envelope->>'aggregateId' = $1`, [id])).toBe(1);
    await expectInvariantsHold();
  });

  it('no callback ever arrives: the reconciler finds the payment via the status query', async () => {
    await api(urls.simGateway, '/admin/faults', { createDelayMs: 4_000, dropCallbacks: true });
    const id = await applyAndWaitForCharge();
    expect((await api(urls.payments, '/payments', { applicationId: id })).status).toBe(202);
    await waitFor('application confirmed by reconciler', async () => (await application(id)).feeStatus === 'paid', 30_000);
    await expectInvariantsHold();
  });

  it('status query wrongly says failed, candidate pays again: the extra capture is refunded exactly once', async () => {
    // Attempt 1: money is captured, but for 3s the status query says 'failed'.
    await api(urls.simGateway, '/admin/faults', { statusLiesFailedMs: 3_000 });
    const id = await applyAndWaitForCharge();
    await api(urls.payments, '/payments', { applicationId: id });
    await waitFor('attempt 1 marked failed', async () => (await payState(id)).attempts[0]?.status === 'failed');

    // Attempt 2: the gateway behaves. The charge becomes paid.
    await api(urls.simGateway, '/admin/reset', {});
    await api(urls.payments, '/payments', { applicationId: id });
    await waitFor('charge paid by attempt 2', async () => (await payState(id)).status === 'paid');

    // The lie ends. The late audit discovers attempt 1 was captured too.
    await sleep(3_000);
    await api(urls.payments, '/admin/reconcile', { auditNow: true });
    await api(urls.payments, '/admin/reconcile', { auditNow: true }); // again: still one refund
    const charge = await waitFor('refund completed', async () => {
      const c = await payState(id);
      return c.refunds[0]?.status === 'completed' ? c : null;
    });
    expect(charge.attempts.filter((a: any) => a.status === 'succeeded')).toHaveLength(2);
    expect(charge.refunds).toHaveLength(1);
    expect(charge.refunds[0].reason).toBe('duplicate_capture');

    // The gateway agrees: exactly one refund for this charge's extra capture.
    const ledger = (await api(urls.simGateway, '/admin/ledger')).body;
    const txns = charge.attempts.map((a: any) => a.gatewayTxnId);
    expect(ledger.refunds.filter((r: any) => txns.includes(r.txnId))).toHaveLength(1);
    expect(await count(`select count(*) as n from applications.outbox where type = 'applications.confirmed' and envelope->>'aggregateId' = $1`, [id])).toBe(1);
    await expectInvariantsHold();
  });

  it('ten simultaneous Pay clicks open exactly one attempt', async () => {
    const id = await applyAndWaitForCharge();
    await Promise.all(Array.from({ length: 10 }, () => api(urls.payments, '/payments', { applicationId: id })));
    await waitFor('charge paid', async () => (await payState(id)).status === 'paid');
    expect((await payState(id)).attempts).toHaveLength(1);
    await expectInvariantsHold();
  });

  it('a waived applicant is confirmed without paying', async () => {
    const id = await applyAndWaitForCharge({ waiverEligible: true });
    expect((await application(id)).feeStatus).toBe('waived');
    const r = await api(urls.payments, '/payments', { applicationId: id });
    expect(r.body.status).toBe('waived');
  });

  it('rejects a forged callback', async () => {
    const r = await fetch(`${urls.payments}/webhooks/gateway`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-signature': 'forged' },
      body: JSON.stringify({ orderId: crypto.randomUUID() }),
    });
    expect(r.status).toBe(401);
  });
});
