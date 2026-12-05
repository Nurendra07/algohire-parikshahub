// Allocation worker: takes run jobs from the `allocation` queue and executes
// them (services/allocation/src/run.ts). It runs as its own container, so it
// can be scaled, killed and restarted independently of the service.
// If this process is killed mid-run, the run's transaction rolls back and
// BullMQ hands the job to another worker after the lock expires.
import { createDb, createLogger, createWorker, env } from '@ph/shared';
import { executeRun } from '@ph/allocation/run';

const log = createLogger('worker-allocation');
const { pool, db } = createDb(env('DATABASE_URL'), { max: 4 });

const w = createWorker<{ runId: string }>('allocation', env('REDIS_URL'), (job) => executeRun(db, job.data.runId, log), {
  concurrency: 1,
  lockDurationMs: 60_000,
  log,
});
log.info('allocation worker ready');

const shutdown = async () => {
  await w.close();
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
