// Integration test against the running compose stack:
//   docker compose run --rm tests
// It proves the messaging backbone every real service will use:
//  1. state + event commit together, and the event reaches the consumer
//  2. the traceId survives HTTP -> outbox -> stream -> consumer
//  3. a duplicate delivery of the same event is a no-op (inbox)
//  4. a service's DB role cannot read another service's schema
import pg from 'pg';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const HELLO = process.env.HELLO_URL;
const PG_ADMIN = process.env.PG_ADMIN_URL;
const REDIS = process.env.REDIS_URL;

describe.skipIf(!HELLO || !PG_ADMIN || !REDIS)('scaffold: outbox -> stream -> consumer', () => {
  let admin: pg.Client;
  let redis: Redis;

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: PG_ADMIN });
    await admin.connect();
    redis = new Redis(REDIS!);
  });
  afterAll(async () => {
    await admin?.end();
    redis?.disconnect();
  });

  async function waitForPong(pingId: string) {
    for (let i = 0; i < 50; i++) {
      const r = await fetch(`${HELLO}/pings/${pingId}`);
      const body = (await r.json()) as { status: string; pong: { traceId: string } | null };
      if (body.status === 'delivered') return body;
      await new Promise((res) => setTimeout(res, 200));
    }
    throw new Error('event never delivered');
  }

  it('delivers the event and keeps the traceId end to end', async () => {
    const traceId = `test-${Date.now()}`;
    const r = await fetch(`${HELLO}/pings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-trace-id': traceId },
      body: JSON.stringify({ message: 'hi' }),
    });
    expect(r.status).toBe(201);
    const { pingId } = (await r.json()) as { pingId: string };
    const body = await waitForPong(pingId);
    expect(body.pong?.traceId).toBe(traceId);

    const { rows } = await admin.query('select published_at from hello.outbox where envelope->>$1 = $2', ['aggregateId', pingId]);
    expect(rows).toHaveLength(1);
    expect(rows[0].published_at).not.toBeNull();
  });

  it('processes a redelivered event exactly once', async () => {
    const r = await fetch(`${HELLO}/pings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'dup' }),
    });
    const { pingId } = (await r.json()) as { pingId: string };
    await waitForPong(pingId);

    // Simulate the broker delivering the same event again.
    const { rows } = await admin.query('select envelope from hello.outbox where envelope->>$1 = $2', ['aggregateId', pingId]);
    const envelope = rows[0].envelope;
    await redis.xadd('ev:hello', '*', 'event', JSON.stringify(envelope));
    await redis.xadd('ev:hello', '*', 'event', JSON.stringify(envelope));
    await new Promise((res) => setTimeout(res, 1_500));

    const inbox = await admin.query('select count(*)::int as n from hello.inbox where event_id = $1', [envelope.id]);
    expect(inbox.rows[0].n).toBe(1);
    const pongs = await admin.query('select count(*)::int as n from hello.pongs where ping_id = $1', [pingId]);
    expect(pongs.rows[0].n).toBe(1);
  });

  it("blocks a service from reading another service's schema", async () => {
    await admin.query('create table if not exists payments.isolation_probe (id int)');
    await admin.query('alter table payments.isolation_probe owner to svc_payments');
    const pw = process.env.DB_PW_HELLO ?? 'hello_local_pw';
    const url = new URL(PG_ADMIN!);
    url.username = 'svc_hello';
    url.password = pw;
    const asHello = new pg.Client({ connectionString: url.toString() });
    await asHello.connect();
    try {
      await expect(asHello.query('select * from payments.isolation_probe')).rejects.toThrow(/permission denied/);
    } finally {
      await asHello.end();
      await admin.query('drop table if exists payments.isolation_probe');
    }
  });
});
