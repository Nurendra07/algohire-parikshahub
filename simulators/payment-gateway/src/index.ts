// Payment gateway simulator. Behaves like a real gateway (orders, signed
// callbacks, a status query, idempotent refunds) and lets tests switch on the
// failures from the brief:
//
//   createDelayMs       answer POST /orders late (the caller times out) but
//                       STILL capture the money
//   outcome             'succeeded' | 'failed'
//   duplicateCallbacks  send N extra copies of the callback
//   holdLastCallback    keep the last copy back until POST /admin/release-held
//                       (the "callback that arrives an hour late")
//   dropCallbacks       send no callbacks at all
//   statusLiesFailedMs  after a capture, the status query says 'failed' for
//                       this long (the callback and the status query disagree)
//
// State lives in Redis so it survives a simulator restart. In-flight timers
// do not: a restarted simulator can lose a pending capture, like a real outage.
import { createHmac, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { createApp, createLogger, createRedis, env, envInt, errorHandler, HttpError } from '@ph/shared';

const log = createLogger('sim-payment-gateway');
const redis = createRedis(env('REDIS_URL'));
const SECRET = env('GATEWAY_WEBHOOK_SECRET', 'gateway_local_secret');

const Faults = z.object({
  createDelayMs: z.number().int().min(0).default(0),
  outcome: z.enum(['succeeded', 'failed']).default('succeeded'),
  processingMs: z.number().int().min(0).default(300),
  duplicateCallbacks: z.number().int().min(0).max(10).default(0),
  holdLastCallback: z.boolean().default(false),
  dropCallbacks: z.boolean().default(false),
  statusLiesFailedMs: z.number().int().min(0).default(0),
});
type Faults = z.infer<typeof Faults>;

const K = {
  faults: 'sim:gw:faults',
  order: (id: string) => `sim:gw:order:${id}`,
  orders: 'sim:gw:orders',
  refund: (id: string) => `sim:gw:refund:${id}`,
  refunds: 'sim:gw:refunds',
  held: 'sim:gw:held',
};

type Order = {
  orderId: string;
  amountPaise: string;
  callbackUrl: string;
  txnId: string;
  status: 'pending' | 'succeeded' | 'failed';
  createdAt: string;
  capturedAt?: string;
  liesUntil?: string;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function getFaults(): Promise<Faults> {
  const raw = await redis.get(K.faults);
  return Faults.parse(raw ? JSON.parse(raw) : {});
}

async function getOrder(id: string): Promise<Order | null> {
  const o = (await redis.hgetall(K.order(id))) as unknown as Order;
  return o.orderId ? o : null;
}

/** POST a signed callback; retry a few times on failure, like real gateways. */
async function sendCallback(body: string, url: string) {
  const signature = createHmac('sha256', SECRET).update(body).digest('hex');
  for (let i = 1; i <= 5; i++) {
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-signature': signature },
        body,
        signal: AbortSignal.timeout(5_000),
      });
      if (r.ok) return;
      log.warn({ status: r.status, attempt: i }, 'callback rejected; retrying');
    } catch (err) {
      log.warn({ err: String(err), attempt: i }, 'callback failed; retrying');
    }
    await sleep(1_000 * i);
  }
}

async function capture(orderId: string, f: Faults) {
  await sleep(f.processingMs);
  const now = Date.now();
  await redis.hset(K.order(orderId), {
    status: f.outcome,
    capturedAt: new Date(now).toISOString(),
    ...(f.statusLiesFailedMs > 0 ? { liesUntil: new Date(now + f.statusLiesFailedMs).toISOString() } : {}),
  });
  if (f.dropCallbacks) return;
  const o = (await getOrder(orderId))!;
  const body = JSON.stringify({ orderId, txnId: o.txnId, status: f.outcome });
  const copies = 1 + f.duplicateCallbacks;
  for (let i = 0; i < copies; i++) {
    if (f.holdLastCallback && i === copies - 1) {
      await redis.rpush(K.held, JSON.stringify({ body, url: o.callbackUrl }));
    } else {
      await sendCallback(body, o.callbackUrl);
    }
  }
}

const app = createApp('sim-payment-gateway');

app.post('/orders', async (req, res) => {
  const { orderId, amountPaise, callbackUrl } = z
    .object({ orderId: z.string().min(1), amountPaise: z.number().int().positive(), callbackUrl: z.url() })
    .parse(req.body);
  const f = await getFaults();
  const existing = await getOrder(orderId);
  if (!existing) {
    const created = await redis.hsetnx(K.order(orderId), 'orderId', orderId);
    if (created) {
      await redis.hset(K.order(orderId), {
        amountPaise: String(amountPaise),
        callbackUrl,
        txnId: `gtx_${randomUUID().slice(0, 12)}`,
        status: 'pending',
        createdAt: new Date().toISOString(),
      });
      await redis.rpush(K.orders, orderId);
      void capture(orderId, f).catch((err) => log.error({ err }, 'capture failed'));
    }
  }
  if (f.createDelayMs) await sleep(f.createDelayMs); // the money still moves
  res.status(201).json({ orderId, status: 'pending' });
});

app.get('/orders/:id', async (req, res) => {
  const o = await getOrder(req.params.id);
  if (!o) throw new HttpError(404, 'order not found');
  const lying = o.status === 'succeeded' && o.liesUntil && Date.now() < Date.parse(o.liesUntil);
  res.json({ status: lying ? 'failed' : o.status, txnId: o.txnId });
});

app.post('/refunds', async (req, res) => {
  const { refundId, txnId, amountPaise } = z
    .object({ refundId: z.string().min(1), txnId: z.string().min(1), amountPaise: z.number().int().positive() })
    .parse(req.body);
  // Idempotent: the first request for a refundId wins; repeats return it.
  const gatewayRefundId = `grf_${randomUUID().slice(0, 12)}`;
  const created = await redis.set(K.refund(refundId), JSON.stringify({ refundId, txnId, amountPaise, gatewayRefundId }), 'NX');
  if (created) await redis.rpush(K.refunds, refundId);
  const stored = JSON.parse((await redis.get(K.refund(refundId)))!);
  res.json({ status: 'refunded', gatewayRefundId: stored.gatewayRefundId });
});

// ---------- admin: fault switches and the ledger ----------
app.get('/admin/faults', async (_req, res) => {
  res.json(await getFaults());
});
app.post('/admin/faults', async (req, res) => {
  const next = Faults.parse({ ...(await getFaults()), ...req.body });
  await redis.set(K.faults, JSON.stringify(next));
  res.json(next);
});
app.post('/admin/reset', async (_req, res) => {
  await redis.del(K.faults);
  res.json(await getFaults());
});
/** Deliver callbacks that were held back ("an hour late"). */
app.post('/admin/release-held', async (_req, res) => {
  let n = 0;
  for (let raw = await redis.lpop(K.held); raw; raw = await redis.lpop(K.held)) {
    const { body, url } = JSON.parse(raw);
    await sendCallback(body, url);
    n++;
  }
  res.json({ released: n });
});
/** What the gateway believes happened: captures and refunds per order. */
app.get('/admin/ledger', async (_req, res) => {
  const ids = await redis.lrange(K.orders, 0, -1);
  const orders = (await Promise.all(ids.map(getOrder))).filter(Boolean);
  const refundIds = await redis.lrange(K.refunds, 0, -1);
  const refunds = await Promise.all(refundIds.map(async (id) => JSON.parse((await redis.get(K.refund(id)))!)));
  res.json({ orders, refunds });
});

app.use(errorHandler(log));
const port = envInt('PORT', 4000);
app.listen(port, () => log.info({ port }, 'payment gateway simulator listening'));
