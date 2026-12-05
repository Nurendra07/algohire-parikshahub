// Standard service lifecycle, so each service file holds only its business
// logic:
//   migrate -> follow the platform clock -> outbox relay -> event consumer
//   -> HTTP routes -> graceful shutdown on SIGTERM.
import { hostname } from 'node:os';
import type { Express } from 'express';
import type { Redis } from 'ioredis';
import { env, envInt } from './config.ts';
import { clock } from './clock.ts';
import { startConsumer, type Handler } from './consumer.ts';
import { createDb, runMigrations, type Db } from './db.ts';
import { streamFor } from './envelope.ts';
import { createApp, errorHandler } from './http.ts';
import { createLogger, type Logger } from './logger.ts';
import { getTraceId } from './trace.ts';
import { recordSpans } from './tracelog.ts';
import { startRelay } from './outbox.ts';
import { createRedis } from './redis.ts';
import type { MessagingTables } from './tables.ts';

export type ServiceContext = {
  name: string;
  db: Db;
  pool: ReturnType<typeof createDb>['pool'];
  redis: Redis;
  log: Logger;
  tables: MessagingTables;
};

export type ServiceDef = {
  name: string; // also the Postgres schema and the stream it produces to
  tables: MessagingTables;
  migrationsFolder: string;
  /** Streams of other services (or its own) this service consumes. */
  subscribe?: string[];
  handlers?: (ctx: ServiceContext) => Record<string, Handler>;
  routes: (app: Express, ctx: ServiceContext) => void;
  /** Max JSON request size (default 1mb). */
  jsonLimit?: string;
  /** Extra background loops (e.g. reconcilers). Return a stop function. */
  background?: (ctx: ServiceContext) => Array<() => Promise<void>>;
};

export async function runService(def: ServiceDef): Promise<void> {
  const log = createLogger(def.name);
  try {
    const { pool, db } = createDb(env('DATABASE_URL'));
    await runMigrations(pool, def.name, def.migrationsFolder);
    const redis = createRedis(env('REDIS_URL'));
    await clock.attach(redis);
    const ctx: ServiceContext = { name: def.name, db, pool, redis, log, tables: def.tables };

    const stops: Array<() => Promise<void>> = [];
    stops.push(startRelay({ pool, schema: def.name, redis, log }).stop);
    if (def.subscribe?.length && def.handlers) {
      const c = startConsumer({
        redis: redis.duplicate(),
        db,
        tables: def.tables,
        group: def.name,
        consumer: hostname(),
        streams: def.subscribe,
        handlers: def.handlers(ctx),
        log,
      });
      stops.push(c.stop);
    }
    stops.push(...(def.background?.(ctx) ?? []));

    const app = createApp(def.name, { jsonLimit: def.jsonLimit });
    // Trace span for every request that changes something.
    app.use((req, res, next) => {
      if (req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE') {
        const traceId = getTraceId();
        res.on('finish', () => {
          if (traceId) void recordSpans(redis, [{ traceId, service: def.name, kind: 'http', name: `${req.method} ${req.path} -> ${res.statusCode}` }]);
        });
      }
      next();
    });
    def.routes(app, ctx);
    app.use(errorHandler(log));
    const port = envInt('PORT', 3000);
    const server = app.listen(port, () => log.info({ port, stream: streamFor(def.name) }, `${def.name} listening`));

    const shutdown = async () => {
      log.info('shutting down');
      server.close();
      await Promise.allSettled([...stops.map((s) => s()), clock.detach()]);
      await pool.end();
      redis.disconnect();
      process.exit(0);
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
  } catch (err) {
    log.fatal({ err }, 'failed to start');
    process.exit(1);
  }
}

/** Repeat `fn` every `everyMs` until stopped; errors are logged, not fatal. */
export function every(everyMs: number, log: Logger, name: string, fn: () => Promise<void>): () => Promise<void> {
  let running = true;
  const loop = (async () => {
    while (running) {
      try {
        await fn();
      } catch (err) {
        log.error({ err }, `${name} failed; will retry`);
      }
      await new Promise((r) => setTimeout(r, everyMs));
    }
  })();
  return async () => {
    running = false;
    await loop;
  };
}
