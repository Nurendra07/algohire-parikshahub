// Small helpers shared by the integration tests (run inside compose).
import { prng } from '@ph/shared';

/**
 * Every random input of a scenario comes from this seed, so a scenario is
 * repeatable: `runner scenario 7 --seed 42` (sets SCENARIO_SEED). On a fresh
 * stack the same seed gives the same run; on a used stack pick a new seed,
 * because data from the earlier run with that seed is still there.
 */
export const SEED = Number(process.env.SCENARIO_SEED ?? Date.now() % 1_000_000_000);
export const rng = (salt: number) => prng(SEED * 31 + salt);
const applicantRng = rng(1);
export const urls = {
  applications: process.env.APPLICATIONS_URL,
  payments: process.env.PAYMENTS_URL,
  simGateway: process.env.SIM_GATEWAY_URL,
};

export async function api<T = any>(base: string | undefined, path: string, body?: unknown, method?: string): Promise<{ status: number; body: T }> {
  const r = await fetch(`${base}${path}`, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  return { status: r.status, body: (text ? JSON.parse(text) : null) as T };
}

/** Poll until `fn` returns a truthy value (or time out with a clear message). */
export async function waitFor<T>(what: string, fn: () => Promise<T | undefined | null | false>, timeoutMs = 20_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await sleep(250);
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let seq = 0;
export function newApplicant(overrides: Record<string, unknown> = {}) {
  seq++;
  return {
    name: `Test Candidate ${seq}`,
    dob: '1999-04-12',
    email: `candidate${SEED}_${seq}@example.test`,
    phone: String(9_000_000_000 + applicantRng.int(0, 99_999_999)),
    category: 'GEN',
    waiverEligible: false,
    districtPrefs: [1, 2, 3],
    ...overrides,
  };
}
