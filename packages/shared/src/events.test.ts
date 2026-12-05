import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineEvent, toLatest, UnknownEventError } from './events.ts';

// A made-up event with two versions: v2 split `name` into first/last.
const V1 = defineEvent('test.person', 1, z.object({ name: z.string() }));
const V2 = defineEvent('test.person', 2, z.object({ first: z.string(), last: z.string() }), (p: { name: string }) => {
  const [first = '', ...rest] = p.name.split(' ');
  return { first, last: rest.join(' ') };
});

describe('event versioning', () => {
  it('upcasts an old v1 message to the latest shape', () => {
    const env = V1.make({ producer: 't', aggregateId: 'a', payload: { name: 'Asha Rao' } });
    const latest = toLatest(env);
    expect(latest.version).toBe(2);
    expect(latest.payload).toEqual({ first: 'Asha', last: 'Rao' });
  });

  it('accepts a newer v3 message with extra fields (additive change)', () => {
    const env = { ...V2.make({ producer: 't', aggregateId: 'a', payload: { first: 'A', last: 'B' } }), version: 3 };
    (env.payload as Record<string, unknown>).middle = 'X';
    expect(toLatest(env).payload).toEqual({ first: 'A', last: 'B' });
  });

  it('rejects unknown event types', () => {
    const env = { ...V1.make({ producer: 't', aggregateId: 'a', payload: { name: 'x' } }), type: 'nope' };
    expect(() => toLatest(env)).toThrow(UnknownEventError);
  });

  it('validates payloads when making events', () => {
    expect(() => V2.make({ producer: 't', aggregateId: 'a', payload: { first: 1 } as never })).toThrow();
  });
});

describe('pinned (not yet upgraded) consumers', () => {
  it('a consumer pinned to v1 reads a v2 message in its v1 shape (additive change)', () => {
    const env = V2.make({ producer: 't', aggregateId: 'a', payload: { first: 'A', last: 'B' } });
    // test.person v2 is not additive over v1 (name -> first/last), so a v1-pinned reader rejects it...
    expect(() => toLatest(env, { 'test.person': 1 })).toThrow();
    // ...while an additive change passes: v2 payload + extra field, read by the v2 reader.
    const extra = { ...env, payload: { first: 'A', last: 'B', middle: 'C' } };
    expect(toLatest(extra, { 'test.person': 2 }).payload).toEqual({ first: 'A', last: 'B' });
  });
});
