import { pino, type Logger } from 'pino';
import { getTraceId } from './trace.ts';

export type { Logger };

/** JSON logs; every line carries the service name and the current traceId. */
export function createLogger(service: string): Logger {
  return pino({
    level: process.env.LOG_LEVEL ?? 'info',
    base: { service },
    mixin: () => {
      const traceId = getTraceId();
      return traceId ? { traceId } : {};
    },
  });
}
