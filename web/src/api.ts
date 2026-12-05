// Tiny client for the gateway API (/api/gw). The session is an HttpOnly cookie.
export async function api<T = any>(path: string, body?: unknown): Promise<T> {
  const r = await fetch(`/api/gw${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
  });
  const text = await r.text();
  const data = text ? JSON.parse(text) : null;
  if (!r.ok) throw new Error(data?.error ?? data?.message ?? `HTTP ${r.status}`);
  return data as T;
}

export type Me = { role: 'candidate' | 'controller' | 'reviewer' | 'hub' | 'department'; name: string; applicationNo?: number };

export const fmt = (iso?: string | null) => (iso ? new Date(iso).toLocaleString() : '—');
