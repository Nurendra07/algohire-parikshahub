import { Redis } from 'ioredis';

export function createRedis(url: string): Redis {
  // maxRetriesPerRequest: null => commands wait for reconnect instead of
  // failing, which blocking stream reads and BullMQ both require.
  return new Redis(url, { maxRetriesPerRequest: null });
}

/** BullMQ wants connection options (it bundles its own ioredis). */
export function bullConnection(url: string) {
  const u = new URL(url);
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    password: u.password || undefined,
    maxRetriesPerRequest: null,
  };
}
