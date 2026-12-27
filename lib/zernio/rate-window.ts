import { createHash } from "node:crypto";
import { getRedisConnection } from "@/lib/queue/client";

/**
 * What Zernio last said is left of each API key's request limit, and how much of
 * it background work (the comment sweep and the page refreshes) may take.
 *
 * Every Zernio response in this process updates it, so background work in the
 * worker can see how much the comment and DM automations beside it are using.
 * It is only ever read by background work; automations never wait on it.
 *
 * Zernio counts requests per workspace, not per key: 60 a minute up to 2
 * connected accounts, 600 from 3. We cannot tell which keys share a workspace,
 * so our own counters are per key. For keys that do share one, the remaining
 * count Zernio reports is what keeps the total down, because it covers them all.
 * https://docs.zernio.com/guides/rate-limits
 *
 * Post analytics have a counter of their own at Zernio.
 */
export type ZernioBucket = "main" | "analytics";

const WINDOW_MS = 60_000;
const DEFAULT_LIMIT = 60;
/**
 * The part of the limit that background work leaves for replies and page loads.
 * All of it together never takes more than the rest, and it stops while less
 * than this is left, whoever used it.
 */
const KEEP_FREE = 0.5;
const ANALYTICS_PER_MINUTE = 30;
const ANALYTICS_KEEP_FREE = 5;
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
  // Follower history is under /analytics/instagram but uses the main counter.
  const key = windowKey(
    apiKey,
    /^\/analytics(?!\/instagram\/)/.test(path) ? "analytics" : "main"
  );
  if (status === 429) {
    windows.set(key, {
      remaining: 0,
      // A longer wait is about another limit, such as comment reads per hour,
      // and must not stop everything else on the key.
      resetAt: now + Math.min(retryAfterMs ?? WINDOW_MS, WINDOW_MS),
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

// All or nothing, so a job never stops halfway for lack of room.
const RESERVE_SCRIPT = `
for i, key in ipairs(KEYS) do
  if tonumber(redis.call("GET", key) or "0") + tonumber(ARGV[i]) > tonumber(ARGV[#KEYS + i]) then
    return 0
  end
end
for i, key in ipairs(KEYS) do
  redis.call("INCRBY", key, ARGV[i])
  redis.call("EXPIRE", key, 120)
end
return 1
`;

/**
 * Takes calls for a background job. Null means go ahead, otherwise it is when to
 * try again. The counts are in Redis, so several workers share them.
 *
 * `finishing` is for the next page of something already started: the job's own
 * share cannot refuse it, but the limit on all background work together can.
 */
export async function takeZernioCalls({
  apiKey,
  purpose,
  main = 0,
  analytics = 0,
  share,
  maxPerMinute = Infinity,
  finishing = false,
  now = Date.now(),
}: {
  apiKey: string;
  /** Each purpose has a share of its own. */
  purpose: string;
  main?: number;
  analytics?: number;
  /** Part of the main limit, from 0 to 1. */
  share: number;
  maxPerMinute?: number;
  finishing?: boolean;
  now?: number;
}): Promise<Date | null> {
  const limit = limits.get(windowKey(apiKey, "main")) ?? DEFAULT_LIMIT;
  for (const [bucket, count, keepFree] of [
    ["main", main, limit * KEEP_FREE],
    ["analytics", analytics, ANALYTICS_KEEP_FREE],
  ] as const) {
    const window = count > 0 && readZernioWindow(apiKey, bucket, now);
    if (window && window.remaining - count < keepFree)
      return new Date(window.resetAt + 500);
  }

  const minute = Math.floor(now / WINDOW_MS);
  const id = createHash("sha256").update(apiKey).digest("hex").slice(0, 24);
  const together = Math.floor(limit * (1 - KEEP_FREE));
  const own = Math.max(1, Math.floor(Math.min(limit * share, maxPerMinute)));
  const counters = [
    ["all", main, together],
    [purpose, main, finishing ? together : own],
    ["analytics", analytics, ANALYTICS_PER_MINUTE],
  ] as const;
  const reserved = await getRedisConnection().eval(
    RESERVE_SCRIPT,
    counters.length,
    ...counters.map(([name]) => `zernio-share:${name}:${id}:${minute}`),
    ...counters.map(([, count]) => count),
    ...counters.map(([, , most]) => most)
  );
  return Number(reserved) === 1
    ? null
    : new Date((minute + 1) * WINDOW_MS + 500);
}
