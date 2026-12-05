// Scoring worker: re-score chunks and normalisation (services/scoring/src/jobs.ts).
// Scales on its own: docker compose up -d --scale worker-scoring=3
import { eq } from 'drizzle-orm';
import { createDb, createLogger, createQueue, createRedis, createWorker, env, envInt } from '@ph/shared';
import { normalise, NotReady, QUEUE, scoreChunk, type Deps, type Job } from '@ph/scoring/jobs';
import { rescoreRuns } from '@ph/scoring/schema';

const log = createLogger('worker-scoring');
const { pool, db } = createDb(env('DATABASE_URL'), { max: 6 });
const redis = createRedis(env('REDIS_URL'));
const queue = createQueue<Job>(QUEUE, env('REDIS_URL'));

const deps: Deps = {
  db,
  log,
  redis,
  enqueue: async (job, jobId) => {
    const existing = await queue.queue.getJob(jobId);
    if (existing) {
      const state = await existing.getState();
      if (state !== 'completed' && state !== 'failed') return;
      await existing.remove();
    }
    await queue.add(job.kind, job, { jobId, attempts: 8, backoff: { type: 'exponential', delay: 2_000 } });
  },
};

const w = createWorker<Job>(
  QUEUE,
  env('REDIS_URL'),
  async (job) => {
    const j = job.data;
    if (j.kind === 'chunk') return scoreChunk(deps, j.runId, j.chunkNo);
    try {
      return await normalise(deps, j.runId, j.reason, j.faultyShift);
    } catch (err) {
      // Record WHY the saga is waiting, so operators (and the run endpoint) can see it.
      if (j.runId) await db.update(rescoreRuns).set({ lastError: String((err as Error).message) }).where(eq(rescoreRuns.id, j.runId));
      if (err instanceof NotReady) log.info({ runId: j.runId, why: (err as Error).message }, 'normalisation not ready; will retry');
      throw err;
    }
  },
  { concurrency: envInt('CONCURRENCY', 2), lockDurationMs: 60_000, log },
);
log.info('scoring worker ready');

const shutdown = async () => {
  await w.close();
  await queue.close();
  await pool.end();
  redis.disconnect();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
