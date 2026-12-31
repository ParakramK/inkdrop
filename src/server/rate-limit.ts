import { getConnInfo } from '@hono/node-server/conninfo';
import type { Context, MiddlewareHandler } from 'hono';

export type RateLimitOptions = {
  limit?: number;
  windowMs?: number;
  now?: () => number;
  clientKey?: (c: Context) => string;
};

type RateLimitConfig = {
  limit: number;
  windowMs: number;
  now: () => number;
  clientKey: (c: Context) => string;
  message: string;
};

type Bucket = {
  count: number;
  resetAt: number;
};

const DEFAULT_PUBLISH_LIMIT = 30;
const DEFAULT_CREDENTIAL_LIMIT = 20;
const DEFAULT_WINDOW_MS = 60_000;
const MAX_TRACKED_BUCKETS = 10_000;

function defaultClientKey(c: Context): string {
  try {
    return getConnInfo(c).remote.address || 'local';
  } catch {
    return 'local';
  }
}

function createRateLimit({
  limit,
  windowMs,
  now,
  clientKey,
  message,
}: RateLimitConfig): MiddlewareHandler {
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
      return c.json({ error: message }, 429);
    }

    bucket.count += 1;
    await next();
  };
}

// In-process fixed window; edge rate limiting still applies in multi-instance deployments.
export function createPublishRateLimit(options: RateLimitOptions = {}): MiddlewareHandler {
  return createRateLimit({
    limit: options.limit ?? DEFAULT_PUBLISH_LIMIT,
    windowMs: options.windowMs ?? DEFAULT_WINDOW_MS,
    now: options.now ?? Date.now,
    clientKey: options.clientKey ?? defaultClientKey,
    message: 'Too many pages published. Try again shortly.',
  });
}

export function createCredentialRateLimit(options: RateLimitOptions = {}): MiddlewareHandler {
  return createRateLimit({
    limit: options.limit ?? DEFAULT_CREDENTIAL_LIMIT,
    windowMs: options.windowMs ?? DEFAULT_WINDOW_MS,
    now: options.now ?? Date.now,
    clientKey: options.clientKey ?? defaultClientKey,
    message: 'Too many credential attempts. Try again shortly.',
  });
}
