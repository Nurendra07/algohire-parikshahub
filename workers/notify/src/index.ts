// Notify worker: sends SMS and WhatsApp deliveries. Each channel's BullMQ
// queue has a GLOBAL rate limiter at the vendor's limit (SMS 100/s), shared by
// every replica, so scaling this worker never floods the vendor. Work beyond
// the limit simply waits in Redis (back-pressure).
import { createDb, createLogger, createWorker, env, envInt } from '@ph/shared';
import { QUEUES, sendDelivery } from '@ph/notifications/send';

const log = createLogger('worker-notify');
const { pool, db } = createDb(env('DATABASE_URL'), { max: 10 });
const VENDOR = env('VENDOR_URL');
const CALLBACK = env('CALLBACK_BASE');

const workers = [
  createWorker<{ deliveryId: string }>(QUEUES.sms, env('REDIS_URL'), (job) => sendDelivery(db, VENDOR, CALLBACK, job.data.deliveryId), {
    concurrency: 20,
    limiter: { max: envInt('SMS_PER_SECOND', 100), duration: 1_000 },
    log,
  }),
  createWorker<{ deliveryId: string }>(QUEUES.whatsapp, env('REDIS_URL'), (job) => sendDelivery(db, VENDOR, CALLBACK, job.data.deliveryId), {
    concurrency: 20,
    limiter: { max: envInt('WHATSAPP_PER_SECOND', 400), duration: 1_000 },
    log,
  }),
];
log.info('notify worker ready');

const shutdown = async () => {
  await Promise.all(workers.map((w) => w.close()));
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
