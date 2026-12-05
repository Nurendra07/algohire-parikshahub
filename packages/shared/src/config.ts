/** Read a required environment variable (or its default). Fails fast at boot. */
export function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === '') throw new Error(`missing env ${name}`);
  return v;
}

export function envInt(name: string, fallback?: number): number {
  const n = Number(env(name, fallback === undefined ? undefined : String(fallback)));
  if (!Number.isFinite(n)) throw new Error(`env ${name} is not a number`);
  return n;
}
