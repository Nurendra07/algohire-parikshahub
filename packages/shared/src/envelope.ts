// Every event on the bus travels in this envelope.
//  - id:          unique per event; consumers dedupe on it (inbox table)
//  - type+version: what the payload means; versions let old and new
//                 producers/consumers run side by side (scenario 17)
//  - traceId:     follows the business flow across services
//  - causationId: the event or command that caused this one
//  - aggregateId: the entity the event is about (e.g. applicationId)
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { clock } from './clock.ts';
import { getTraceId, newTraceId } from './trace.ts';

export const EnvelopeSchema = z.object({
  id: z.uuid(),
  type: z.string().min(1),
  version: z.number().int().positive(),
  producer: z.string().min(1),
  occurredAt: z.iso.datetime(),
  traceId: z.string().min(1),
  causationId: z.string().nullable(),
  aggregateId: z.string().min(1),
  payload: z.unknown(),
});

export type Envelope<P = unknown> = Omit<z.infer<typeof EnvelopeSchema>, 'payload'> & { payload: P };

export function makeEnvelope<P>(args: {
  type: string;
  version: number;
  producer: string;
  aggregateId: string;
  payload: P;
  causationId?: string | null;
}): Envelope<P> {
  return {
    id: randomUUID(),
    type: args.type,
    version: args.version,
    producer: args.producer,
    occurredAt: clock.now().toISOString(),
    traceId: getTraceId() ?? newTraceId(),
    causationId: args.causationId ?? null,
    aggregateId: args.aggregateId,
    payload: args.payload,
  };
}

/** Redis stream that carries events produced by a service. */
export function streamFor(producer: string): string {
  return `ev:${producer}`;
}
