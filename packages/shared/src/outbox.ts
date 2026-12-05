// Transactional outbox + relay.
//
// 1. Domain code calls addToOutbox(tx, envelope) INSIDE its transaction.
// 2. The relay (running in every replica of the service) claims unpublished
//    rows with FOR UPDATE SKIP LOCKED, XADDs them to the Redis stream, then
//    stamps published_at and commits.
// If the process dies after XADD but before COMMIT, the rows are published
// again on the next pass: delivery is at-least-once, and consumers dedupe
// on the event id (see consumer.ts).
import type pg from 'pg';
import type { Redis } from 'ioredis';
import { streamFor, type Envelope } from './envelope.ts';
import type { Tx } from './db.ts';
import type { MessagingTables } from './tables.ts';
import type { Logger } from './logger.ts';
import { recordSpans } from './tracelog.ts';

export async function addToOutbox(tx: Tx, tables: MessagingTables, env: Envelope): Promise<void> {
  await tx.insert(tables.outbox).values({
    eventId: env.id,
    stream: streamFor(env.producer),
    type: env.type,
    version: env.version,
    envelope: env,
  });
}

/** Bulk version for large batches (seeding, allocation results). Same transaction rules. */
export async function addManyToOutbox(tx: Tx, tables: MessagingTables, envs: Envelope[], chunk = 1_000): Promise<void> {
  for (let i = 0; i < envs.length; i += chunk) {
    await tx.insert(tables.outbox).values(
      envs.slice(i, i + chunk).map((env) => ({
        eventId: env.id,
        stream: streamFor(env.producer),
        type: env.type,
        version: env.version,
        envelope: env,
      })),
    );
  }
}

/** Publish one batch. Returns how many events were published. */
export async function relayOnce(pool: pg.Pool, schema: string, redis: Redis, batch = 200): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const { rows } = await client.query<{ seq: string; stream: string; envelope: Envelope }>(
      `select seq, stream, envelope from "${schema}".outbox
        where published_at is null
        order by seq
        limit $1
        for update skip locked`,
      [batch],
    );
    if (rows.length === 0) {
      await client.query('commit');
      return 0;
    }
    const pipe = redis.pipeline();
    for (const r of rows) pipe.xadd(r.stream, '*', 'event', JSON.stringify(r.envelope));
    const results = (await pipe.exec()) ?? [];
    const failed = results.find(([err]) => err);
    if (failed) throw failed[0];

    await client.query(`update "${schema}".outbox set published_at = now() where seq = any($1::bigint[])`, [
      rows.map((r) => r.seq),
    ]);
    await client.query('commit');
    await recordSpans(redis, rows.map((r) => ({ traceId: r.envelope.traceId, service: schema, kind: 'event.published' as const, name: `${r.envelope.type} v${r.envelope.version}`, detail: { eventId: r.envelope.id, stream: r.stream, aggregateId: r.envelope.aggregateId } })));
    return rows.length;
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Run the relay until stop() is called. Polls fast while there is work. */
export function startRelay(opts: { pool: pg.Pool; schema: string; redis: Redis; log: Logger; idleMs?: number }) {
  let running = true;
  const idleMs = opts.idleMs ?? 200;
  const loop = (async () => {
    while (running) {
      try {
        const n = await relayOnce(opts.pool, opts.schema, opts.redis);
        if (n === 0) await sleep(idleMs);
      } catch (err) {
        opts.log.error({ err }, 'outbox relay failed; retrying');
        await sleep(1_000);
      }
    }
  })();
  return {
    stop: async () => {
      running = false;
      await loop;
    },
  };
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}
