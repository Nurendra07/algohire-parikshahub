// Event catalogue + versioning.
//
// Each event type has one or more versions. A newer version may declare an
// `upcast` that turns the previous version's payload into its own shape.
// Consumers always receive the LATEST known shape:
//   - older message  -> upcast step by step to the latest version
//   - newer message  -> validated against the latest schema we know; additive
//                       changes pass (zod ignores unknown keys), breaking ones
//                       fail and go to the dead-letter stream for a human.
import { z } from 'zod';
import { makeEnvelope, type Envelope } from './envelope.ts';

type AnySchema = z.ZodType;

type VersionDef = {
  version: number;
  schema: AnySchema;
  upcast?: (prev: any) => unknown;
};

const registry = new Map<string, VersionDef[]>();

export type EventDef<S extends AnySchema> = {
  type: string;
  version: number;
  schema: S;
  /** Build an envelope for this event (validates the payload first). */
  make: (args: {
    producer: string;
    aggregateId: string;
    payload: z.infer<S>;
    causationId?: string | null;
  }) => Envelope<z.infer<S>>;
  /** Narrow a received envelope to this event. */
  is: (env: Envelope) => env is Envelope<z.infer<S>>;
};

export function defineEvent<S extends AnySchema>(
  type: string,
  version: number,
  schema: S,
  upcast?: (prev: any) => z.infer<S>,
): EventDef<S> {
  const versions = registry.get(type) ?? [];
  if (versions.some((v) => v.version === version)) {
    throw new Error(`event ${type} v${version} defined twice`);
  }
  versions.push({ version, schema, upcast });
  versions.sort((a, b) => a.version - b.version);
  registry.set(type, versions);

  return {
    type,
    version,
    schema,
    make: (args) =>
      makeEnvelope({ ...args, type, version, payload: schema.parse(args.payload) as z.infer<S> }),
    is: (env): env is Envelope<z.infer<S>> => env.type === type,
  };
}

export class UnknownEventError extends Error {}

/**
 * Event versions a consumer is pinned to, e.g. EVENT_PIN="scanning.sheet_received@1".
 * A pinned consumer behaves like a service that has NOT been upgraded yet: it
 * reads every message in its pinned shape (newer, additive versions still pass).
 */
export function pinsFromEnv(raw = process.env.EVENT_PIN ?? ''): Record<string, number> {
  const out: Record<string, number> = {};
  for (const part of raw.split(',').map((x) => x.trim()).filter(Boolean)) {
    const [type, v] = part.split('@');
    if (type && v) out[type] = Number(v);
  }
  return out;
}

/** Bring a received envelope to the latest known version of its type (or the pinned one). */
export function toLatest(env: Envelope, pins: Record<string, number> = {}): Envelope {
  const all = registry.get(env.type);
  if (!all || all.length === 0) throw new UnknownEventError(`unknown event type ${env.type}`);
  const pin = pins[env.type];
  const versions = pin ? all.filter((v) => v.version <= pin) : all;
  if (versions.length === 0) throw new UnknownEventError(`no version <= ${pin} of ${env.type}`);
  const latest = versions[versions.length - 1]!;

  if (env.version >= latest.version) {
    // Same or newer than we know: validate against our latest shape.
    return { ...env, version: latest.version, payload: latest.schema.parse(env.payload) };
  }

  let payload: unknown = versions.find((v) => v.version === env.version)?.schema.parse(env.payload);
  if (payload === undefined) throw new UnknownEventError(`unknown version ${env.type} v${env.version}`);
  for (const v of versions) {
    if (v.version <= env.version) continue;
    if (!v.upcast) throw new UnknownEventError(`no upcast to ${env.type} v${v.version}`);
    payload = v.schema.parse(v.upcast(payload));
  }
  return { ...env, version: latest.version, payload };
}
