// The result-day read model in Redis. Lookups (results-api) read ONLY this,
// so they keep working with scoring, the results builder and Postgres down.
//
//   results:rev:<N>     hash  applicationNo -> JSON result
//   results:rev:<N>:meta hash  reason, publishAt, total
//   results:schedule    zset  member = revision, score = publishAt (ms)
//
// A revision is added to the schedule only after its whole hash is written,
// so a half-written revision can never be served. Which revision a lookup sees
// is decided at request time: the highest revision number whose publishAt <= now.
// Nobody sees a result before the announced minute.
import { createHash } from 'node:crypto';
import type { Redis } from 'ioredis';

export const SCHEDULE = 'results:schedule';
export const revKey = (n: number) => `results:rev:${n}`;
export const metaKey = (n: number) => `results:rev:${n}:meta`;

export const dobHash = (applicationNo: number, dob: string) => createHash('sha256').update(`${applicationNo}|${dob}`).digest('hex');

export type PublicResult = {
  revision: number;
  rank: number;
  normalised: number;
  raw: number;
  shift: number;
  keyVersion: number;
  normVersion: number;
  dobHash: string;
  previous: { revision: number; rank: number | null; normalised: number | null } | null;
};

export async function writeRevision(
  redis: Redis,
  revision: number,
  meta: { reason: string; publishAt: Date; total: number },
  rows: Array<{ applicationNo: number } & Omit<PublicResult, 'revision'>>,
) {
  await redis.del(revKey(revision));
  for (let i = 0; i < rows.length; i += 5_000) {
    const pipe = redis.pipeline();
    for (const r of rows.slice(i, i + 5_000)) {
      const { applicationNo, ...rest } = r;
      pipe.hset(revKey(revision), String(applicationNo), JSON.stringify({ revision, ...rest }));
    }
    await pipe.exec();
  }
  await redis.hset(metaKey(revision), { reason: meta.reason, publishAt: meta.publishAt.toISOString(), total: String(meta.total) });
  // Last: make it schedulable. Before this line the revision cannot be served.
  await redis.zadd(SCHEDULE, meta.publishAt.getTime(), String(revision));
}

/**
 * The revision visible at `nowMs`: the HIGHEST revision number whose
 * publishAt has passed, or null when nothing is published yet. Highest number,
 * not latest time: a correction (revision N+1) must win over an older revision
 * that happened to be scheduled for a later minute.
 */
export async function liveRevision(redis: Redis, nowMs: number): Promise<number | null> {
  const due = await redis.zrangebyscore(SCHEDULE, '-inf', nowMs);
  return due.length ? Math.max(...due.map(Number)) : null;
}
