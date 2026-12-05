// Admit-card worker: takes 'plan' and 'chunk' jobs from the `admitcards`
// queue. CPU-bound (PDF rendering), so run one replica per spare core:
//   docker compose up -d --scale worker-admitcards=3
// Killing a replica mid-chunk is safe: see services/admitcards/src/generate.ts.
import { createDb, createLogger, createQueue, createRedis, createStorage, createWorker, env, envInt } from '@ph/shared';
import { generateChunk, planRun, QUEUE, type Deps } from '@ph/admitcards/generate';

const log = createLogger('worker-admitcards');
const { pool, db } = createDb(env('DATABASE_URL'), { max: 6 });
const redis = createRedis(env('REDIS_URL'));
const queue = createQueue<{ kind: 'plan' | 'chunk'; cardRunId: string; chunkNo?: number }>(QUEUE, env('REDIS_URL'));

const deps: Deps = {
  db,
  log,
  storage: createStorage(),
  redis,
  allocationUrl: env('ALLOCATION_URL'),
  applicationsUrl: env('APPLICATIONS_URL'),
  publicBaseUrl: env('PUBLIC_BASE_URL', 'http://localhost:3104'),
  enqueueChunk: async (cardRunId, chunkNo, priority) => {
    const jobId = `chunk-${cardRunId}-${chunkNo}`;
    const job = await queue.queue.getJob(jobId);
    if (job) {
      const state = await job.getState();
      if (state !== 'completed' && state !== 'failed') return;
      await job.remove();
    }
    await queue.add('chunk', { kind: 'chunk', cardRunId, chunkNo }, { jobId, priority });
  },
};

const w = createWorker<{ kind: 'plan' | 'chunk'; cardRunId: string; chunkNo?: number }>(
  QUEUE,
  env('REDIS_URL'),
  async (job) => {
    if (job.data.kind === 'plan') return planRun(deps, job.data.cardRunId);
    return generateChunk(deps, job.data.cardRunId, job.data.chunkNo!);
  },
  // A killed worker's job goes back to the queue once its lock expires.
  { concurrency: envInt('CONCURRENCY', 2), lockDurationMs: 20_000, log },
);
log.info('admit-card worker ready');

const shutdown = async () => {
  await w.close();
  await queue.close();
  await pool.end();
  redis.disconnect();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
