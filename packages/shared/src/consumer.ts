// Event consumer on Redis Streams (one consumer group per subscribing service).
//
// Guarantees:
//  - Duplicates: the inbox row (consumer, event_id) is inserted in the same DB
//    transaction as the handler's writes. A redelivered event finds the row
//    and is skipped.
//  - Crash mid-handler: the message is never XACKed, so it stays pending.
//    Another replica re-claims it after `claimIdleMs` (XPENDING + XCLAIM).
//  - Poison messages: after `maxDeliveries` attempts the message is copied to
//    `dlq:<group>` and acked, so it does not block the messages behind it.
//  - Versions: envelopes are brought to the latest known shape (events.ts).
//  - Order: delivery order is not guaranteed across replicas. Handlers that
//    care must compare aggregate versions or timestamps themselves.
import type { Redis } from 'ioredis';
import { EnvelopeSchema, type Envelope } from './envelope.ts';
import { pinsFromEnv, toLatest } from './events.ts';
import { runWithTrace } from './trace.ts';
import { recordSpans } from './tracelog.ts';
import type { Db, Tx } from './db.ts';
import type { MessagingTables } from './tables.ts';
import type { Logger } from './logger.ts';

export type Handler = (tx: Tx, env: Envelope) => Promise<void>;

export type ConsumerOptions = {
  redis: Redis; // used for blocking reads; give the consumer its own connection
  db: Db;
  tables: MessagingTables;
  group: string; // e.g. 'scoring'
  consumer: string; // unique per replica, e.g. hostname
  streams: string[]; // e.g. ['ev:scanning']
  handlers: Record<string, Handler>;
  log: Logger;
  maxDeliveries?: number;
  claimIdleMs?: number;
};

type StreamEntry = [id: string, fields: string[]];

export function startConsumer(o: ConsumerOptions) {
  const maxDeliveries = o.maxDeliveries ?? 5;
  const pins = pinsFromEnv();
  const claimIdleMs = o.claimIdleMs ?? 30_000;
  let running = true;

  const ensureGroups = async () => {
    for (const s of o.streams) {
      try {
        // '0' = a new group reads the whole history (read models can rebuild).
        await o.redis.xgroup('CREATE', s, o.group, '0', 'MKSTREAM');
      } catch (err) {
        if (!String(err).includes('BUSYGROUP')) throw err;
      }
    }
  };

  const handle = async (stream: string, [id, fields]: StreamEntry) => {
    const raw = fields[fields.indexOf('event') + 1];
    let env: Envelope;
    try {
      env = toLatest(EnvelopeSchema.parse(JSON.parse(raw ?? 'null')) as Envelope, pins);
    } catch (err) {
      o.log.error({ err, stream, id }, 'unreadable event; sending to DLQ');
      await deadLetter(stream, id, raw ?? '', String(err));
      return;
    }
    const handler = o.handlers[env.type];
    if (handler) {
      await runWithTrace(env.traceId, () =>
        o.db.transaction(async (tx) => {
          const fresh = await tx
            .insert(o.tables.inbox)
            .values({ consumer: o.group, eventId: env.id, eventType: env.type })
            .onConflictDoNothing()
            .returning({ id: o.tables.inbox.eventId });
          if (fresh.length === 0) {
            o.log.debug({ eventId: env.id, type: env.type }, 'duplicate event skipped');
            return;
          }
          await handler(tx, env);
        }),
      );
      await recordSpans(o.redis, [{ traceId: env.traceId, service: o.group, kind: 'event.handled', name: `${env.type} v${env.version}`, detail: { eventId: env.id } }]);
    }
    await o.redis.xack(stream, o.group, id);
  };

  const deadLetter = async (stream: string, id: string, raw: string, reason: string) => {
    await o.redis.xadd(`dlq:${o.group}`, '*', 'stream', stream, 'id', id, 'event', raw, 'reason', reason);
    await o.redis.xack(stream, o.group, id);
  };

  /**
   * Fast path: handle a whole batch in ONE transaction (one commit instead
   * of fifty). Same guarantees: each event's inbox row and its handler's
   * writes commit together. If anything in the batch fails, the batch rolls
   * back and the caller falls back to one event at a time, so a single bad
   * event cannot hold up the others.
   */
  const handleBatch = async (stream: string, entries: StreamEntry[]) => {
    const parsed: Envelope[] = [];
    for (const [id, fields] of entries) {
      const raw = fields[fields.indexOf('event') + 1];
      try {
        parsed.push(toLatest(EnvelopeSchema.parse(JSON.parse(raw ?? 'null')) as Envelope, pins));
      } catch {
        throw new Error(`unreadable event ${id}`); // let the per-event path dead-letter it
      }
    }
    await o.db.transaction(async (tx) => {
      for (const env of parsed) {
        const handler = o.handlers[env.type];
        if (!handler) continue;
        const fresh = await tx
          .insert(o.tables.inbox)
          .values({ consumer: o.group, eventId: env.id, eventType: env.type })
          .onConflictDoNothing()
          .returning({ id: o.tables.inbox.eventId });
        if (fresh.length === 0) continue;
        await runWithTrace(env.traceId, () => handler(tx, env));
      }
    });
    await o.redis.xack(stream, o.group, ...entries.map(([id]) => id));
    await recordSpans(o.redis, parsed.filter((env) => o.handlers[env.type]).map((env) => ({ traceId: env.traceId, service: o.group, kind: 'event.handled' as const, name: `${env.type} v${env.version}`, detail: { eventId: env.id } })));
  };

  const processEntries = async (stream: string, entries: StreamEntry[]) => {
    if (entries.length > 1) {
      try {
        await handleBatch(stream, entries);
        return;
      } catch (err) {
        o.log.warn({ err: String(err), stream, n: entries.length }, 'batch failed; retrying one by one');
      }
    }
    for (const entry of entries) {
      try {
        await handle(stream, entry);
      } catch (err) {
        // Not acked: stays pending, retried after claimIdleMs.
        o.log.error({ err, stream, id: entry[0] }, 'handler failed; will retry');
      }
    }
  };

  /** Re-claim messages another replica (or we) failed to finish. */
  const reclaim = async () => {
    for (const s of o.streams) {
      const pending = (await o.redis.call('XPENDING', s, o.group, 'IDLE', claimIdleMs, '-', '+', 100)) as [
        string,
        string,
        number,
        number,
      ][];
      for (const [id, , , deliveries] of pending) {
        if (deliveries >= maxDeliveries) {
          const got = (await o.redis.xrange(s, id, id)) as StreamEntry[];
          const fields = got[0]?.[1] ?? [];
          o.log.error({ stream: s, id, deliveries }, 'event kept failing; sending to DLQ');
          await deadLetter(s, id, fields[fields.indexOf('event') + 1] ?? '', `failed ${deliveries} times`);
          continue;
        }
        const claimed = (await o.redis.xclaim(s, o.group, o.consumer, claimIdleMs, id)) as StreamEntry[];
        await processEntries(s, claimed);
      }
    }
  };

  const loop = (async () => {
    await ensureGroups();
    let lastClaim = 0;
    while (running) {
      try {
        if (performance.now() - lastClaim > claimIdleMs / 3) {
          lastClaim = performance.now();
          await reclaim();
        }
        const res = (await o.redis.xreadgroup(
          'GROUP', o.group, o.consumer,
          'COUNT', 200,
          'BLOCK', 1_000,
          'STREAMS', ...o.streams, ...o.streams.map(() => '>'),
        )) as [string, StreamEntry[]][] | null;
        for (const [stream, entries] of res ?? []) await processEntries(stream, entries);
      } catch (err) {
        if (!running) break;
        o.log.error({ err }, 'consumer loop error; retrying');
        await new Promise((r) => setTimeout(r, 1_000));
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
