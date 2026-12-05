// Cross-service trace timeline. Every service and worker records small spans
// under trace:<traceId> in Redis (a list, kept 1 day, capped at 2,000 spans):
//   http             a mutating request (POST/PUT) and its status
//   event.published  the outbox relay put an event on the stream
//   event.handled    a consumer group handled an event
//   job.start / job.done / job.failed   a worker ran a job
// One trace id therefore shows a candidate's journey or a bulk job's fan-out
// across every service. (In production: OpenTelemetry + Jaeger/Tempo.)
import { hostname } from 'node:os';
import type { Redis } from 'ioredis';

export type Span = { at: string; service: string; kind: 'http' | 'event.published' | 'event.handled' | 'job.start' | 'job.done' | 'job.failed'; name: string; detail?: Record<string, unknown> };

const TTL_S = 24 * 3600;
const CAP = 2_000;
export const traceKey = (traceId: string) => `trace:${traceId}`;

/** Record spans (best effort: tracing must never break the work it observes). */
export async function recordSpans(redis: Redis, spans: Array<{ traceId: string } & Omit<Span, 'at'>>) {
  if (spans.length === 0) return;
  try {
    const pipe = redis.pipeline();
    const at = new Date().toISOString();
    for (const { traceId, ...s } of spans) {
      const k = traceKey(traceId);
      pipe.rpush(k, JSON.stringify({ at, host: hostname(), ...s }));
      pipe.ltrim(k, -CAP, -1);
      pipe.expire(k, TTL_S);
    }
    await pipe.exec();
  } catch {
    /* ignore: observability is best effort */
  }
}

export async function readTrace(redis: Redis, traceId: string): Promise<(Span & { host: string })[]> {
  return (await redis.lrange(traceKey(traceId), 0, -1)).map((s) => JSON.parse(s));
}
