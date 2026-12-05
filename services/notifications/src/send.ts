// Sending one delivery (used by the notify WORKER). The BullMQ queue's global
// rate limiter keeps us at the vendor's limit; a 429 anyway (another sender,
// clock skew) is retried with back-off. The delivery id is the vendor
// clientRef, so a retry after a crash is de-duplicated by the vendor.
import { and, eq } from 'drizzle-orm';
import { clock, type Db } from '@ph/shared';
import { campaigns, deliveries } from './schema.ts';

export const QUEUES = { sms: 'notify-sms', whatsapp: 'notify-whatsapp' } as const;

export async function sendDelivery(db: Db, vendorUrl: string, callbackBase: string, deliveryId: string) {
  const [d] = await db.select().from(deliveries).where(eq(deliveries.id, deliveryId));
  // Queued from inside an event transaction, the job can arrive before that
  // transaction commits: retry rather than skip, or the message would never go.
  if (!d) throw new Error(`delivery ${deliveryId} not visible yet; retrying`);
  if (d.status !== 'queued') return 'skipped';
  const [c] = await db.select().from(campaigns).where(eq(campaigns.id, d.campaignId));
  const r = await fetch(`${vendorUrl}/${d.channel}/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ to: d.phone, text: c!.text, clientRef: d.id, callbackUrl: `${callbackBase}/webhooks/${d.channel}` }),
    signal: AbortSignal.timeout(10_000),
  });
  if (r.status === 429) throw new Error('vendor rate limit (429); retrying');
  if (!r.ok) throw new Error(`vendor ${d.channel} ${r.status}`);
  const { messageId } = (await r.json()) as { messageId: string };
  await db
    .update(deliveries)
    .set({ status: 'sent', vendorMessageId: messageId, sentAt: clock.now() })
    .where(and(eq(deliveries.id, d.id), eq(deliveries.status, 'queued')));
  return 'sent';
}
