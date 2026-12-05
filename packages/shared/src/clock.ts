// Injectable clock. The brief requires "time is something your system can be
// told", so deadlines and the result-publication minute are testable without
// waiting. Domain code must use clock.now(); this is the ONLY file allowed to
// call Date.now().
//
// The offset is shared through Redis: an admin call sets `clock:offsetMs` and
// publishes on `clock:changed`, so every service and worker moves together.
import type { Redis } from 'ioredis';

export const CLOCK_KEY = 'clock:offsetMs';
export const CLOCK_CHANNEL = 'clock:changed';

export class Clock {
  private offsetMs = 0;
  private sub?: Redis;
  private poll?: NodeJS.Timeout;

  now(): Date {
    return new Date(this.nowMs());
  }

  nowMs(): number {
    return Date.now() + this.offsetMs;
  }

  getOffsetMs(): number {
    return this.offsetMs;
  }

  /** Follow the shared offset in Redis (subscribe + a slow poll as backup). */
  async attach(redis: Redis): Promise<void> {
    await this.refresh(redis);
    this.sub = redis.duplicate();
    await this.sub.subscribe(CLOCK_CHANNEL);
    this.sub.on('message', () => void this.refresh(redis));
    this.poll = setInterval(() => void this.refresh(redis), 5_000);
    this.poll.unref();
  }

  async detach(): Promise<void> {
    if (this.poll) clearInterval(this.poll);
    if (this.sub) await this.sub.quit();
  }

  private async refresh(redis: Redis): Promise<void> {
    const raw = await redis.get(CLOCK_KEY);
    this.offsetMs = raw ? Number(raw) : 0;
  }
}

/** Process-wide clock used by all domain code. */
export const clock = new Clock();

/** Set the platform time: pass a target instant, or null to return to real time. */
export async function setPlatformTime(redis: Redis, target: Date | null): Promise<number> {
  const offset = target ? target.getTime() - Date.now() : 0;
  await redis.set(CLOCK_KEY, String(offset));
  await redis.publish(CLOCK_CHANNEL, String(offset));
  return offset;
}
