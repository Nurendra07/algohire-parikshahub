// BullMQ helpers for bulk and slow work (allocation, admit cards, ingestion,
// scoring, notifications).
//  - retries with exponential back-off
//  - priority: lower number = more urgent (a reissued card beats the bulk run)
//  - dead letter: a job that exhausts its attempts is copied to `<name>-dlq`
//    so it can be inspected and replayed, never silently lost
//  - traceId travels inside job data and is restored in the worker
import { Queue, Worker, type Job, type JobsOptions } from 'bullmq';
import { bullConnection, createRedis } from './redis.ts';
import { recordSpans } from './tracelog.ts';
import { getTraceId, newTraceId, runWithTrace } from './trace.ts';
import type { Logger } from './logger.ts';

export const PRIORITY = { urgent: 1, normal: 5, bulk: 10 } as const;

export type Traced<T> = T & { traceId: string };

export function createQueue<T>(name: string, redisUrl: string) {
  const queue = new Queue<Traced<T>>(name, {
    connection: bullConnection(redisUrl),
    defaultJobOptions: {
      attempts: 5,
      backoff: { type: 'exponential', delay: 1_000 },
      removeOnComplete: { count: 10_000 },
      removeOnFail: false,
    },
  });
  return {
    queue,
    add: (jobName: string, data: T, opts: JobsOptions = {}) =>
      queue.add(jobName as never, { ...data, traceId: getTraceId() ?? newTraceId() } as never, opts),
    close: () => queue.close(),
  };
}

export function createWorker<T>(
  name: string,
  redisUrl: string,
  processor: (job: Job<Traced<T>>) => Promise<unknown>,
  opts: { concurrency?: number; lockDurationMs?: number; log: Logger; limiter?: { max: number; duration: number } },
) {
  const dlq = new Queue(`${name}-dlq`, { connection: bullConnection(redisUrl) });
  const traceRedis = createRedis(redisUrl);
  const span = (job: Job<Traced<T>>, kind: 'job.start' | 'job.done' | 'job.failed', detail: Record<string, unknown> = {}) =>
    recordSpans(traceRedis, [{ traceId: job.data.traceId, service: `worker:${name}`, kind, name: `${name}/${job.name}`, detail: { jobId: job.id, attempt: job.attemptsMade + 1, ...detail } }]);
  const worker = new Worker<Traced<T>>(
    name,
    (job) =>
      runWithTrace(job.data.traceId, async () => {
        await span(job, 'job.start');
        try {
          const r = await processor(job);
          await span(job, 'job.done');
          return r;
        } catch (err) {
          await span(job, 'job.failed', { error: String((err as Error).message).slice(0, 200) });
          throw err;
        }
      }),
    {
    connection: bullConnection(redisUrl),
    concurrency: opts.concurrency ?? 4,
    // How long a job may run before BullMQ treats its worker as dead and
    // hands the job to another worker (the lock is renewed while alive).
    lockDuration: opts.lockDurationMs ?? 30_000,
    // A job whose worker died is "stalled" and handed out again. Allow a few
    // crashes before giving up (then it goes to the DLQ; sweepers re-queue).
    maxStalledCount: 5,
    stalledInterval: 15_000,
    // Global rate limit across every worker of this queue (e.g. a vendor's 100/s).
    ...(opts.limiter ? { limiter: opts.limiter } : {}),
  });
  worker.on('failed', (job, err) => {
    if (!job) return;
    const attempts = job.opts.attempts ?? 1;
    opts.log.warn({ jobId: job.id, attempt: job.attemptsMade, err: err.message }, `${name} job failed`);
    if (job.attemptsMade >= attempts) {
      void dlq.add('dead', { original: job.data, jobId: job.id, error: err.message });
    }
  });
  return {
    worker,
    close: async () => {
      await worker.close();
      await dlq.close();
      traceRedis.disconnect();
    },
  };
}
