// Ingest worker: turns a fully received upload into individual sheets
// (services/scanning/src/ingest.ts). Scales on its own:
//   docker compose up -d --scale worker-ingest=3
import { createDb, createLogger, createStorage, createWorker, env, envInt } from '@ph/shared';
import { INGEST_QUEUE, ingestUpload } from '@ph/scanning/ingest';

const log = createLogger('worker-ingest');
const { pool, db } = createDb(env('DATABASE_URL'), { max: 4 });
const storage = createStorage();

const w = createWorker<{ uploadId: string }>(INGEST_QUEUE, env('REDIS_URL'), (job) => ingestUpload(db, storage, log, job.data.uploadId), {
  concurrency: envInt('CONCURRENCY', 2),
  lockDurationMs: 60_000,
  log,
});
log.info('ingest worker ready');

const shutdown = async () => {
  await w.close();
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
