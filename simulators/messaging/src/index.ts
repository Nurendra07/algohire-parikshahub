// SMS + WhatsApp vendor simulator (scenario 13).
//
//  SMS:      hard limit 100 messages/second (more -> 429). Silently drops 2%:
//            the send is accepted, but no delivery receipt EVER comes.
//            Receipts for the rest arrive after about 0.5-1.5 s.
//  WhatsApp: more reliable (no drops by default), but receipts arrive late (3-8 s).
//
// Both de-duplicate on the caller's clientRef: sending the same clientRef
// twice returns the first message id and is NOT delivered again (like real
// vendors' idempotency keys). The ledger (GET /admin/stats) counts what each
// phone actually received per channel, so duplicates are visible from the
// vendor's side, and it records the highest messages-per-second seen.
// Fault switches: POST /admin/faults.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { createApp, createLogger, envInt, errorHandler } from '@ph/shared';

const log = createLogger('sim-messaging');

type Channel = 'sms' | 'whatsapp';
const config: Record<Channel, { ratePerSec: number; dropRate: number; receiptMinMs: number; receiptMaxMs: number }> = {
  sms: { ratePerSec: 100, dropRate: 0.02, receiptMinMs: 500, receiptMaxMs: 1_500 },
  whatsapp: { ratePerSec: 500, dropRate: 0, receiptMinMs: 3_000, receiptMaxMs: 8_000 },
};

type Msg = { id: string; channel: Channel; to: string; text: string; dropped: boolean; at: number };
const byRef = new Map<string, Msg>();
const received = new Map<string, number>(); // `${channel}|${to}|${text}` -> times actually received
const window: Record<Channel, { second: number; count: number; maxSeen: number; rejected: number; accepted: number; dropped: number }> = {
  sms: { second: 0, count: 0, maxSeen: 0, rejected: 0, accepted: 0, dropped: 0 },
  whatsapp: { second: 0, count: 0, maxSeen: 0, rejected: 0, accepted: 0, dropped: 0 },
};

const Send = z.object({ to: z.string().min(5), text: z.string().min(1), clientRef: z.string().min(1), callbackUrl: z.url() });

function admit(channel: Channel): boolean {
  const w = window[channel];
  const sec = Math.floor(Date.now() / 1_000);
  if (sec !== w.second) {
    w.second = sec;
    w.count = 0;
  }
  if (w.count >= config[channel].ratePerSec) {
    w.rejected++;
    return false;
  }
  w.count++;
  w.maxSeen = Math.max(w.maxSeen, w.count);
  return true;
}

const app = createApp('sim-messaging');

for (const channel of ['sms', 'whatsapp'] as const) {
  app.post(`/${channel}/send`, (req, res) => {
    const m = Send.parse(req.body);
    const existing = byRef.get(`${channel}|${m.clientRef}`);
    if (existing) return void res.json({ messageId: existing.id, duplicateRef: true }); // idempotent: not sent again
    if (!admit(channel)) return void res.status(429).json({ error: `rate limit: ${config[channel].ratePerSec}/s` });

    const c = config[channel];
    const dropped = Math.random() < c.dropRate;
    const msg: Msg = { id: `${channel}_${randomUUID().slice(0, 10)}`, channel, to: m.to, text: m.text, dropped, at: Date.now() };
    byRef.set(`${channel}|${m.clientRef}`, msg);
    window[channel].accepted++;
    if (dropped) {
      window[channel].dropped++; // accepted, then silently lost: no receipt
    } else {
      const key = `${channel}|${m.to}|${m.text}`;
      received.set(key, (received.get(key) ?? 0) + 1);
      const delay = c.receiptMinMs + Math.random() * (c.receiptMaxMs - c.receiptMinMs);
      setTimeout(() => {
        void fetch(m.callbackUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ clientRef: m.clientRef, messageId: msg.id, status: 'delivered' }),
        }).catch((err) => log.warn({ err: String(err) }, 'receipt delivery failed'));
      }, delay);
    }
    res.json({ messageId: msg.id });
  });
}

app.get('/admin/stats', (_req, res) => {
  let duplicates = 0;
  for (const n of received.values()) if (n > 1) duplicates++;
  res.json({ sms: window.sms, whatsapp: window.whatsapp, phonesReceivingDuplicates: duplicates, config });
});
/** Messages one phone received on a channel containing some text (the test checks per candidate). */
app.get('/admin/received', (req, res) => {
  const { channel, to, text } = z.object({ channel: z.enum(['sms', 'whatsapp']), to: z.string(), text: z.string() }).parse(req.query);
  res.json({ times: received.get(`${channel}|${to}|${text}`) ?? 0 });
});
app.post('/admin/faults', (req, res) => {
  const f = z
    .object({ channel: z.enum(['sms', 'whatsapp']), ratePerSec: z.number().int().positive().optional(), dropRate: z.number().min(0).max(1).optional(), receiptMinMs: z.number().int().min(0).optional(), receiptMaxMs: z.number().int().min(0).optional() })
    .parse(req.body);
  const { channel, ...rest } = f;
  Object.assign(config[channel], Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)));
  res.json(config);
});
app.post('/admin/reset', (_req, res) => {
  byRef.clear();
  received.clear();
  for (const ch of ['sms', 'whatsapp'] as const) Object.assign(window[ch], { second: 0, count: 0, maxSeen: 0, rejected: 0, accepted: 0, dropped: 0 });
  res.json({ reset: true });
});

app.use(errorHandler(log));
const port = envInt('PORT', 4000);
app.listen(port, () => log.info({ port }, 'messaging vendor simulator listening'));
