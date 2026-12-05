// Scenario 16: "A corrupt sheet image enters the queue. It does not block
// anything behind it, and someone is told."
//  - corrupt sheets inside a batch: recorded and flagged; every readable sheet
//    behind them reaches scoring; an alert names each one (controller + hub)
//  - a poison EVENT in the live stream: the consumer dead-letters it and keeps
//    processing what comes after; the dead-letter watcher raises an alert
import { Redis } from 'ioredis';
import { afterAll, describe, expect, it } from 'vitest';
import { api, SEED, waitFor } from './helpers.ts';

const SCAN = process.env.SCANNING_URL;
const SCORE = process.env.SCORING_URL;
const NOTIFY = process.env.NOTIFICATIONS_URL;
const HUB = process.env.SIM_HUB_URL;

describe.skipIf(!SCAN || !SCORE || !NOTIFY || !HUB)('scenario 16: a corrupt sheet blocks nothing, and someone is told', () => {
  const redis = new Redis(process.env.REDIS_URL!);
  afterAll(() => redis.disconnect());
  const base = 3_000_000 + (SEED % 90_000) * 10;

  it('corrupt sheets are flagged; the rest flow on; each corrupt sheet raises an alert', async () => {
    const up = (await api(HUB, '/admin/upload', { hubId: 'hub-16', seed: base, sheets: 100, startApplicationNo: base, shift: 1, corruptCount: 3 })).body;
    const done = await waitFor('ingested', async () => {
      const u = (await api(SCAN, `/uploads/${up.uploadId}`)).body;
      return u.status === 'ingested' ? u : null;
    }, 120_000);
    expect(done.ingestResult).toMatchObject({ new: 100, corrupt: 3 });

    // Everything behind the corrupt ones reached scoring (the last sheet of the batch).
    await waitFor('last sheet reached scoring', async () => (await api(SCORE, `/sheets/SH-1-${base + 99}`)).status === 200, 60_000);

    // Someone is told: one alert per corrupt sheet, for the controller and the hub.
    const alerts = await waitFor('3 corrupt-sheet alerts', async () => {
      const a = ((await api(NOTIFY, '/admin/alerts?audience=hub')).body as any[]).filter((x) => x.kind === 'corrupt_sheet' && x.detail.uploadId === up.uploadId);
      return a.length === 3 ? a : null;
    }, 60_000);
    expect(alerts.map((a) => a.detail.sheetId).sort()).toEqual([`SH-1-${base}`, `SH-1-${base + 1}`, `SH-1-${base + 2}`]);
  }, 300_000);

  it('a poison event is dead-lettered without blocking the stream, and raises an alert', async () => {
    const before = await redis.xlen('dlq:scoring').catch(() => 0);
    // Garbage straight into the live stream scoring consumes, then a real batch behind it.
    await redis.xadd('ev:scanning', '*', 'event', '{"this is": "not an event envelope"');
    const nb = base + 500;
    const up = (await api(HUB, '/admin/upload', { hubId: 'hub-16', seed: nb, sheets: 20, startApplicationNo: nb, shift: 1 })).body;
    await waitFor('batch behind the poison ingested', async () => (await api(SCAN, `/uploads/${up.uploadId}`)).body.status === 'ingested', 120_000);

    // The stream kept flowing: the sheets behind the poison reached scoring.
    await waitFor('sheets behind the poison reached scoring', async () => (await api(SCORE, `/sheets/SH-1-${nb + 19}`)).status === 200, 60_000);
    // The poison went to the dead-letter stream...
    expect(await redis.xlen('dlq:scoring')).toBeGreaterThan(before);
    // ...and a person is told.
    await waitFor('dead-letter alert raised', async () => {
      const a = ((await api(NOTIFY, '/admin/alerts?audience=controller')).body as any[]).filter((x) => x.kind === 'dead_letter_events' && x.detail.queue === 'dlq:scoring');
      return a.length > 0 ? a : null;
    }, 60_000);
  }, 300_000);
});
