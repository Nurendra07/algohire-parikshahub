import express, { type ErrorRequestHandler, type Express } from 'express';
import { traceMiddleware } from './trace.ts';
import type { Logger } from './logger.ts';

export type RawBodyRequest = import('express').Request & { rawBody?: string };

/** Express app with JSON, trace propagation and /health. */
export function createApp(service: string, opts: { jsonLimit?: string } = {}): Express {
  const app = express();
  app.disable('x-powered-by');
  // Keep the raw bytes too: webhook signatures are computed over them.
  app.use(
    express.json({
      limit: opts.jsonLimit ?? '1mb',
      verify: (req, _res, buf) => {
        (req as RawBodyRequest).rawBody = buf.toString('utf8');
      },
    }),
  );
  app.use(traceMiddleware);
  app.get('/health', (_req, res) => {
    res.json({ service, ok: true });
  });
  return app;
}

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Add last: turns thrown errors into JSON responses. */
export function errorHandler(log: Logger): ErrorRequestHandler {
  return (err, _req, res, _next) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    if (err?.name === 'ZodError') {
      res.status(400).json({ error: 'invalid request', issues: err.issues });
      return;
    }
    log.error({ err }, 'unhandled error');
    res.status(500).json({ error: 'internal error' });
  };
}
