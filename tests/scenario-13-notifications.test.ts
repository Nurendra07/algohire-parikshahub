// Scenario 13: "9 lakh SMS are sent through a vendor limited to 100 a second
// that silently drops 2%. Candidates who were not reached are found and
// reached another way, and nobody gets a duplicate." (Invariant 9.)
// Scaled down: 3,000 recipients at the real 100/s limit and 2% silent drop;
// the receipt timeout is 15 s instead of 10 min.
import { describe, expect, it } from 'vitest';
import { api, waitFor } from './helpers.ts';

const NOTIFY = process.env.NOTIFICATIONS_URL;
const VENDOR = process.env.SIM_MESSAGING_URL;
const LOOKUP = process.env.RESULTS_API_URL;
const N = Number(process.env.RECIPIENTS ?? 3_000);

describe.skipIf(!NOTIFY || !VENDOR || !LOOKUP)('scenario 13: SMS at 100/s with 2% silent loss, WhatsApp fallback, no duplicates', () => {
  it(`reaches all ${N} candidates, each at most once per channel`, async () => {
    await api(VENDOR, '/admin/reset', {});
    await api(VENDOR, '/admin/faults', { channel: 'sms', ratePerSec: 100, dropRate: 0.02 });

    const live = (await api(LOOKUP, '/results')).body;
    expect(live.published).toBe(true); // run scenario 12 first if nothing is live

    const t0 = Date.now();
    const c = (await api(NOTIFY, '/admin/campaigns', { revision: live.revision, limit: N, receiptTimeoutMs: 15_000 })).body;
    expect(c.recipients).toBe(Math.min(N, live.total));

    const done = await waitFor('campaign completed', async () => {
      const s = (await api(NOTIFY, `/admin/campaigns/${c.campaignId}`)).body;
      return s.status === 'completed' ? s : null;
    }, 900_000);
    const seconds = Math.round((Date.now() - t0) / 1000);

    // Everyone with contact details reached through at least one channel. A
    // ranked roll number with no applicant record (test uploads) has no phone:
    // it is counted as unreached, never skipped silently.
    const contactable = c.recipients - c.withoutContact;
    expect(contactable).toBeGreaterThan(0);
    expect(done.reached).toBe(contactable);
    expect(done.unreached).toBe(c.withoutContact);

    const vendor = (await api(VENDOR, '/admin/stats')).body;
    const count = (ch: string, st: string) => done.deliveries.filter((d: any) => d.channel === ch && d.status === st).reduce((n: number, d: any) => n + d.n, 0);
    const smsDelivered = count('sms', 'delivered');
    const smsSilent = count('sms', 'sent'); // accepted but never confirmed
    const wa = done.deliveries.filter((d: any) => d.channel === 'whatsapp').reduce((n: number, d: any) => n + d.n, 0);

    // The vendor silently lost some SMS; exactly those candidates got WhatsApp.
    expect(vendor.sms.dropped).toBeGreaterThan(0);
    expect(smsSilent).toBe(vendor.sms.dropped);
    expect(wa).toBeGreaterThanOrEqual(vendor.sms.dropped);
    expect(smsDelivered + vendor.sms.dropped).toBe(contactable);

    // The 100/s limit held at the vendor, and nobody received a duplicate on any channel.
    expect(vendor.sms.maxSeen).toBeLessThanOrEqual(100);
    expect(vendor.phonesReceivingDuplicates).toBe(0);
    const inv = (await api(NOTIFY, `/admin/invariants?campaignId=${c.campaignId}`)).body;
    expect(inv.invariant9).toEqual({ sentTwiceOnOneChannel: [], unreachedAfterAllChannels: [] });

    console.log(
      `notified ${contactable} of ${c.recipients} (${c.withoutContact} without contact details) in ${seconds}s: SMS delivered ${smsDelivered}, silently dropped ${vendor.sms.dropped} -> WhatsApp ${wa}; ` +
        `vendor max ${vendor.sms.maxSeen}/s, 429s ${vendor.sms.rejected} (retried, not duplicated); duplicates 0`,
    );
  }, 1_200_000);
});
