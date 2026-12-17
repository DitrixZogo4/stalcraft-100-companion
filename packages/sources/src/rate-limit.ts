import type { RateLimiter } from "./types.ts";

export interface RateLimiterOptions {
  readonly now: () => Date;
  readonly sleep: (ms: number) => Promise<void>;
}

/**
 * In-process sliding-window rate limiter keyed by host. Requests are spaced so
 * that at most `requestsPerMinute` requests start within any 60 second window.
 * Waiters are serialized per host through a promise chain so concurrent jobs
 * cannot bypass the limit.
 */
export function createRateLimiter(options: RateLimiterOptions): RateLimiter {
  const windows = new Map<string, number[]>();
  const queues = new Map<string, Promise<void>>();

  async function acquireNow(host: string, requestsPerMinute: number): Promise<void> {
    const limit = Math.max(1, Math.trunc(requestsPerMinute));
    const windowMs = 60_000;
    const key = host.toLowerCase();

    for (;;) {
      const now = options.now().getTime();
      const stamps = (windows.get(key) ?? []).filter((stamp) => now - stamp < windowMs);
      windows.set(key, stamps);
      if (stamps.length < limit) {
        stamps.push(now);
        return;
      }
      const oldest = stamps[0] ?? now;
      const waitMs = Math.max(1, oldest + windowMs - now);
      await options.sleep(waitMs);
    }
  }

  return {
    acquire(host: string, requestsPerMinute: number): Promise<void> {
      const key = host.toLowerCase();
      const previous = queues.get(key) ?? Promise.resolve();
      const next = previous.then(
        () => acquireNow(key, requestsPerMinute),
        () => acquireNow(key, requestsPerMinute),
      );
      queues.set(
        key,
        next.then(
          () => undefined,
          () => undefined,
        ),
      );
      return next;
    },
  };
}
