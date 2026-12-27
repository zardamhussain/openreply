import { createHash } from "node:crypto";
import { getRedisConnection } from "@/lib/queue/client";

/**
 * What Zernio last said is left of each API key's request limit, and the share
 * of it background work may take.
 *
 * Every Zernio response in this process updates it, so background work in the
 * worker can see how much the comment and DM automations beside it are using.
 * It is only ever read by background work; automations never wait on it.
 *
 * Zernio counts requests per workspace, in one-minute windows: 60 a minute up
 * to 2 connected accounts, 600 from 3. Keys of one Zernio workspace share it.
 * https://docs.zernio.com/guides/rate-limits
 *
 * Analytics calls have a counter of their own at Zernio.
 */
export type ZernioBucket = "main" | "analytics";

const WINDOW_MS = 60_000;
const DEFAULT_LIMIT = 60;
/** Background work stops when less than this part of the window is left. */
const KEEP_FREE = 0.5;
const windows = new Map<string, { remaining: number; resetAt: number }>();
/** Requests a minute, as last reported. A 429 may describe another limit. */
const limits = new Map<string, number>();

const windowKey = (apiKey: string, bucket: ZernioBucket) =>
  `${bucket}:${apiKey}`;

export function noteZernioResponse({
  apiKey,
  path,
  status,
  headers,
  retryAfterMs,
  now = Date.now(),
}: {
  apiKey: string;
  path: string;
  status: number;
  headers?: Pick<Headers, "get">;
  retryAfterMs?: number;
  now?: number;
}) {
  const key = windowKey(
    apiKey,
    path.startsWith("/analytics") ? "analytics" : "main"
  );
  if (status === 429) {
    windows.set(key, {
      remaining: 0,
      resetAt: now + (retryAfterMs ?? WINDOW_MS),
    });
    return;
  }
  const header = headers?.get("x-ratelimit-remaining");
  if (header === null || header === undefined || header === "") return;
  const remaining = Number(header);
  if (!Number.isFinite(remaining)) return;
  const limit = Number(headers?.get("x-ratelimit-limit"));
  if (limit > 0) limits.set(key, limit);
  const reset = Number(headers?.get("x-ratelimit-reset")) * 1000;
  windows.set(key, {
    remaining,
    // Clocks differ, and a bad reset must not block refreshes for long.
    resetAt: reset > now ? Math.min(reset, now + WINDOW_MS) : now + 10_000,
  });
}

/** Null when nothing is known about the current window. */
export function readZernioWindow(
  apiKey: string,
  bucket: ZernioBucket,
  now = Date.now()
) {
  const window = windows.get(windowKey(apiKey, bucket));
  return window && window.resetAt > now ? window : null;
}

/**
 * Takes one main-bucket call from a background job's share of the current
 * minute. False means stop until the next minute. The count is in Redis, so
 * several workers share it, and each `purpose` has its own.
 *
 * `finishing` is for the next page of something already started: it counts, but
 * only the floor under the remaining requests can refuse it.
 */
export async function takeZernioCall({
  apiKey,
  purpose,
  share,
  maxPerMinute = Infinity,
  finishing = false,
  now = Date.now(),
}: {
  apiKey: string;
  purpose: string;
  /** Part of the limit, from 0 to 1. */
  share: number;
  maxPerMinute?: number;
  finishing?: boolean;
  now?: number;
}): Promise<boolean> {
  const limit = limits.get(windowKey(apiKey, "main")) ?? DEFAULT_LIMIT;
  const window = readZernioWindow(apiKey, "main", now);
  if (window && window.remaining - 1 < limit * KEEP_FREE) return false;

  const id = createHash("sha256").update(apiKey).digest("hex").slice(0, 24);
  const key = `zernio-share:${purpose}:${id}:${Math.floor(now / WINDOW_MS)}`;
  const redis = getRedisConnection();
  const used = await redis.incr(key);
  if (used === 1) await redis.expire(key, 120);
  return (
    finishing ||
    used <= Math.max(1, Math.floor(Math.min(limit * share, maxPerMinute)))
  );
}
