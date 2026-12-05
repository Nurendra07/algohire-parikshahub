// Trace propagation: one traceId follows a request through HTTP calls,
// outbox events and queue jobs. AsyncLocalStorage keeps it implicit, so
// domain code never has to pass it around by hand.
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

type TraceContext = { traceId: string };

const als = new AsyncLocalStorage<TraceContext>();

export const TRACE_HEADER = 'x-trace-id';

export function newTraceId(): string {
  return randomUUID();
}

export function getTraceId(): string | undefined {
  return als.getStore()?.traceId;
}

export function runWithTrace<T>(traceId: string, fn: () => T): T {
  return als.run({ traceId }, fn);
}

/** Express middleware: reuse the caller's x-trace-id or start a new one. */
export function traceMiddleware(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.header(TRACE_HEADER);
  const traceId = incoming && incoming.length <= 100 ? incoming : newTraceId();
  res.setHeader(TRACE_HEADER, traceId);
  als.run({ traceId }, next);
}
