import { getConnInfo } from '@hono/node-server/conninfo';
import type { Context, MiddlewareHandler } from 'hono';

type PublishRateLimitOptions = {
  limit?: number;
  windowMs?: number;
  now?: () => number;
  clientKey?: (c: Context) => string;
};

type Bucket = {
  count: number;
  resetAt: number;
};

const DEFAULT_LIMIT = 30;
const DEFAULT_WINDOW_MS = 60_000;
const MAX_TRACKED_BUCKETS = 10_000;

function defaultClientKey(c: Context): string {
  try {
    return getConnInfo(c).remote.address || 'local';
  } catch {
    return 'local';
  }
}

// In-process fixed window; edge rate limiting still applies in multi-instance deployments.
export function createPublishRateLimit({
  limit = DEFAULT_LIMIT,
  windowMs = DEFAULT_WINDOW_MS,
  now = Date.now,
  clientKey = defaultClientKey,
}: PublishRateLimitOptions = {}): MiddlewareHandler {
  const buckets = new Map<string, Bucket>();

  return async (c, next) => {
    const currentTime = now();
    const key = clientKey(c);
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= currentTime) {
      bucket = { count: 0, resetAt: currentTime + windowMs };
      if (buckets.size >= MAX_TRACKED_BUCKETS) {
        for (const [bucketKey, entry] of buckets) {
          if (entry.resetAt <= currentTime) {
            buckets.delete(bucketKey);
          }
        }
        while (buckets.size >= MAX_TRACKED_BUCKETS) {
          const oldestKey = buckets.keys().next().value;
          if (oldestKey === undefined) {
            break;
          }
          buckets.delete(oldestKey);
        }
      }
      buckets.set(key, bucket);
    }

    if (bucket.count >= limit) {
      const retryAfterSeconds = Math.max(1, Math.ceil((bucket.resetAt - currentTime) / 1000));
      c.header('Retry-After', String(retryAfterSeconds));
      return c.json({ error: 'Too many pages published. Try again shortly.' }, 429);
    }

    bucket.count += 1;
    await next();
  };
}
