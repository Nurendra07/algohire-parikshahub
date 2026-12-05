// results-api: the result-day LOOKUP service. It reads ONLY the Redis read
// model and is not given the address of scoring, the results builder or any
// database, so it keeps answering when they are all down. Scale it out for
// result day: docker compose up -d --scale results-api=4
//
//  GET /results/:applicationNo?dob=YYYY-MM-DD
//    -> the visible revision is chosen at request time: the newest revision
//       whose publishAt <= platform clock. Before the announced minute:
//       404 "not published yet", for everyone at once.
//    -> roll number + date of birth must match (invariant 10); a mismatch looks
//       exactly like "no result", so roll numbers cannot be probed.
import { z } from 'zod';
import { clock, createApp, createLogger, createRedis, env, envInt, errorHandler } from '@ph/shared';
import { dobHash, liveRevision, metaKey, revKey, type PublicResult } from './readmodel.ts';

const log = createLogger('results-api');
const redis = createRedis(env('REDIS_URL'));
await clock.attach(redis);

// The visible revision changes at most at a publication minute; cache it for
// 250 ms of REAL time (monotonic). Bug found by scenario 14: timing the cache
// with the platform clock froze it after the clock was moved back.
let cached: { at: number; revision: number | null } = { at: -Infinity, revision: null };
async function visible(): Promise<number | null> {
  const t = performance.now();
  if (t - cached.at > 250) cached = { at: t, revision: await liveRevision(redis, clock.nowMs()) };
  return cached.revision;
}

const app = createApp('results-api');

app.get('/results/:applicationNo', async (req, res) => {
  const applicationNo = z.coerce.number().int().positive().parse(req.params.applicationNo);
  const { dob } = z.object({ dob: z.iso.date() }).parse(req.query);
  res.setHeader('x-served-from', 'redis-read-model');
  const revision = await visible();
  if (revision === null) return void res.status(404).json({ status: 'not_published', message: 'Results have not been published yet.' });
  const raw = await redis.hget(revKey(revision), String(applicationNo));
  const r = raw ? (JSON.parse(raw) as PublicResult) : null;
  if (!r || r.dobHash !== dobHash(applicationNo, dob)) {
    return void res.status(404).json({ status: 'not_found', message: 'No result for this roll number and date of birth.' });
  }
  const meta = await redis.hgetall(metaKey(revision));
  res.json({
    applicationNo,
    revision,
    publishedAt: meta.publishAt,
    revisionReason: meta.reason,
    rank: r.rank,
    of: Number(meta.total),
    normalised: r.normalised,
    raw: r.raw,
    shift: r.shift,
    trace: { keyVersion: r.keyVersion, normVersion: r.normVersion },
    changedSincePrevious: r.previous && (r.previous.rank !== r.rank || r.previous.normalised !== r.normalised) ? r.previous : null,
  });
});

app.get('/results', async (_req, res) => {
  const revision = await visible();
  if (revision === null) return void res.json({ published: false });
  const meta = await redis.hgetall(metaKey(revision));
  res.json({ published: true, revision, publishedAt: meta.publishAt, reason: meta.reason, total: Number(meta.total) });
});

app.use(errorHandler(log));
const port = envInt('PORT', 3000);
app.listen(port, () => log.info({ port }, 'results-api listening (reads only the Redis read model)'));
