// Scenario 17: "One event type changes shape. Services on the old and new
// versions run side by side, and nothing breaks."
// Live setup (compose.yml):
//  - worker-ingest emits scanning.sheet_received v2 (adds hubId); the OLD
//    worker-ingest-legacy still emits v1; both take jobs from the same queue
//  - scoring is upgraded (v1 messages are upcast: hubId 'unknown')
//  - notifications is NOT upgraded (EVENT_PIN=scanning.sheet_received@1): it
//    reads v2 messages in their v1 shape (the change is additive)
import { Redis } from 'ioredis';
import { afterAll, describe, expect, it } from 'vitest';
import { api, SEED, waitFor } from './helpers.ts';

const SCAN = process.env.SCANNING_URL;
const SCORE = process.env.SCORING_URL;
const NOTIFY = process.env.NOTIFICATIONS_URL;
const HUB = process.env.SIM_HUB_URL;

describe.skipIf(!SCAN || !SCORE || !NOTIFY || !HUB)('scenario 17: v1 and v2 of an event, side by side', () => {
  const redis = new Redis(process.env.REDIS_URL!);
  afterAll(() => redis.disconnect());
  const base = 5_000_000 + (SEED % 90_000) * 100;

  it('mixed v1/v2 traffic: upgraded and not-yet-upgraded consumers both keep working, nothing dead-lettered', async () => {
    const versions = async () => {
      const rows = (await api(SCAN, '/admin/event-versions')).body as { type: string; version: number; n: number }[];
      const n = (v: number) => rows.find((r) => r.type === 'scanning.sheet_received' && r.version === v)?.n ?? 0;
      return { v1: n(1), v2: n(2) };
    };
    const dlq = async () => ({ scoring: await redis.xlen('dlq:scoring'), notifications: await redis.xlen('dlq:notifications') });
    const before = await versions();
    const dlqBefore = await dlq();

    // 10 batches at once: the old and the new ingest workers both pick some up.
    const batches = Array.from({ length: 10 }, (_, i) => ({ hubId: `hub-17-${i}`, seed: base + i, sheets: 10, startApplicationNo: base + i * 10, shift: 1, corruptCount: 1 }));
    const ups = (await Promise.all(batches.map((b) => api(HUB, '/admin/upload', b)))).map((r) => r.body.uploadId as string);
    for (const id of ups) await waitFor(`upload ${id} ingested`, async () => (await api(SCAN, `/uploads/${id}`)).body.status === 'ingested', 120_000);

    const after = await versions();
    expect(after.v1).toBeGreaterThan(before.v1); // the legacy producer emitted v1
    expect(after.v2).toBeGreaterThan(before.v2); // the new producer emitted v2

    // The upgraded consumer (scoring) has every sheet: hubId from v2, 'unknown' from upcast v1.
    const hubs = new Set<string>();
    for (const b of batches) {
      for (let i = 1; i < 10; i++) {
        const s = await waitFor(`SH-1-${b.startApplicationNo + i} in scoring`, async () => {
          const r = await api(SCORE, `/sheets/SH-1-${b.startApplicationNo + i}`);
          return r.status === 200 ? r.body : null;
        }, 60_000);
        hubs.add(s.hubId === 'unknown' ? 'unknown' : 'known');
      }
    }
    expect(hubs).toEqual(new Set(['known', 'unknown']));

    // The NOT-upgraded consumer (notifications, pinned to v1) still acted on every batch,
    // v1 or v2: one corrupt-sheet alert per batch.
    await waitFor('pinned consumer alerted for all 10 corrupt sheets', async () => {
      const a = ((await api(NOTIFY, '/admin/alerts?audience=hub')).body as any[]).filter((x) => x.kind === 'corrupt_sheet' && ups.includes(x.detail.uploadId));
      return a.length === 10;
    }, 60_000);

    // Nothing broke: no event of this run was dead-lettered by either consumer.
    expect(await dlq()).toEqual(dlqBefore);
  }, 600_000);
});
