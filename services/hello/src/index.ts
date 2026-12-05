// Scaffold service. POST /pings writes a ping and its event in ONE
// transaction. The relay publishes the event to `ev:hello`, and this
// service's own consumer group records a pong. GET /pings/:id shows whether
// the round trip finished. Removed once the real services exist.
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  Events, addToOutbox, clock, createApp, createDb, createLogger, createRedis, env, envInt, errorHandler,
  getTraceId, HttpError, runMigrations, setPlatformTime, startConsumer, startRelay, streamFor,
} from '@ph/shared';
import { inbox, outbox, pings, pongs, SCHEMA } from './schema.ts';

const SERVICE = 'hello';
const log = createLogger(SERVICE);
const tables = { outbox, inbox };

async function main() {
  const { pool, db } = createDb(env('DATABASE_URL'));
  await runMigrations(pool, SCHEMA, fileURLToPath(new URL('../drizzle', import.meta.url)));

  const redis = createRedis(env('REDIS_URL'));
  await clock.attach(redis);

  const relay = startRelay({ pool, schema: SCHEMA, redis, log });
  const consumer = startConsumer({
    redis: redis.duplicate(),
    db,
    tables,
    group: SERVICE,
    consumer: hostname(),
    streams: [streamFor(SERVICE)],
    log,
    handlers: {
      [Events.HelloPinged.type]: async (tx, e) => {
        if (!Events.HelloPinged.is(e)) return;
        await tx
          .insert(pongs)
          .values({ pingId: e.payload.pingId, traceId: e.traceId, receivedAt: clock.now() })
          .onConflictDoNothing();
      },
    },
  });

  const app = createApp(SERVICE);

  app.post('/pings', async (req, res) => {
    const { message } = z.object({ message: z.string().min(1).max(200) }).parse(req.body);
    const id = randomUUID();
    await db.transaction(async (tx) => {
      await tx.insert(pings).values({ id, message, createdAt: clock.now() });
      await addToOutbox(tx, tables, Events.HelloPinged.make({ producer: SERVICE, aggregateId: id, payload: { pingId: id, message } }));
    });
    res.status(201).json({ pingId: id, traceId: getTraceId() });
  });

  app.get('/pings/:id', async (req, res) => {
    const id = z.uuid().parse(req.params.id);
    const [ping] = await db.select().from(pings).where(eq(pings.id, id));
    if (!ping) throw new HttpError(404, 'ping not found');
    const [pong] = await db.select().from(pongs).where(eq(pongs.pingId, id));
    res.json({ ping, pong: pong ?? null, status: pong ? 'delivered' : 'pending' });
  });

  // Platform clock (test/demo control). Moves every service together.
  app.get('/admin/clock', (_req, res) => {
    res.json({ now: clock.now().toISOString(), offsetMs: clock.getOffsetMs() });
  });
  app.post('/admin/clock', async (req, res) => {
    const { now } = z.object({ now: z.iso.datetime().nullable() }).parse(req.body);
    const offsetMs = await setPlatformTime(redis, now ? new Date(now) : null);
    res.json({ offsetMs });
  });

  app.use(errorHandler(log));
  const port = envInt('PORT', 3000);
  const server = app.listen(port, () => log.info({ port }, `${SERVICE} listening`));

  const shutdown = async () => {
    log.info('shutting down');
    server.close();
    await Promise.allSettled([relay.stop(), consumer.stop(), clock.detach()]);
    await pool.end();
    redis.disconnect();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  log.fatal({ err }, 'failed to start');
  process.exit(1);
});
