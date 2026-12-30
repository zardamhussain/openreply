/**
 * An Instagram account that was moved between Zernio and Meta can have the
 * same message or button tap reported by both. They give it different IDs, so
 * the job ID cannot tell. Comments keep one ID and do not need this.
 */
import { createHash } from "node:crypto";
import { getRedisConnection } from "./client";

/** How far apart the two reports of one event may say it happened. */
const SAME_EVENT_MS = 30_000;
const KEEP_SECONDS = 60 * 60;

export type EventSource = "META" | "ZERNIO";

/** True when the other provider already reported this event. */
export async function reportedByOther({
  accountId,
  userId,
  content,
  source,
  at,
}: {
  accountId: string;
  userId: string;
  /** The message text or the button's payload. */
  content: string;
  source: EventSource;
  at: number;
}): Promise<boolean> {
  const digest = createHash("sha256").update(`${userId}\n${content.trim()}`).digest("hex");
  const key = `provider-overlap:${accountId}:${digest}`;
  const redis = getRedisConnection();
  const value = `${source}:${at}`;
  if (await redis.set(key, value, "EX", KEEP_SECONDS, "NX")) return false;
  const [firstSource, firstAt] = ((await redis.get(key)) ?? "").split(":");
  if (firstSource && firstSource !== source && Math.abs(at - Number(firstAt)) < SAME_EVENT_MS)
    return true;
  // The same person again, or the same provider delivering once more.
  await redis.set(key, value, "EX", KEEP_SECONDS);
  return false;
}
