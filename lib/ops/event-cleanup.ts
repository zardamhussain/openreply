/**
 * Optional cleanup of old OperationalEvent rows.
 *
 * Off unless OPERATIONAL_EVENT_CLEANUP_ENABLED is exactly "true", because it
 * deletes data for good.
 */

import { prisma } from "@/lib/db/client";

const RUN_INTERVAL_MS = 60 * 60_000;
const FIRST_RUN_DELAY_MS = 60_000;
const BATCH_SIZE = 1_000;
const MAX_BATCHES_PER_RUN = 50;
const BATCH_PAUSE_MS = 250;

/** Days of events to keep, or null when cleanup must not run. */
export function eventRetentionDays(
  env: Record<string, string | undefined> = process.env
): number | null {
  if (env.OPERATIONAL_EVENT_CLEANUP_ENABLED !== "true") return null;
  const days = Number(env.OPERATIONAL_EVENT_RETENTION_DAYS || 30);
  if (!Number.isInteger(days) || days < 1) {
    console.error(
      "[Event cleanup] OPERATIONAL_EVENT_RETENTION_DAYS must be a whole number of at least 1. Nothing was deleted."
    );
    return null;
  }
  return days;
}

/**
 * Deletes events older than `days`, a small batch at a time so no lock is held
 * for long. Two kinds are kept at any age because pages read them: the history
 * of a scheduled post (payload.postId) and failed token refreshes.
 */
export async function deleteOldEvents({
  days,
  batchSize = BATCH_SIZE,
  maxBatches = MAX_BATCHES_PER_RUN,
  pauseMs = BATCH_PAUSE_MS,
}: {
  days: number;
  batchSize?: number;
  maxBatches?: number;
  pauseMs?: number;
}): Promise<number> {
  let total = 0;
  for (let batch = 0; batch < maxBatches; batch++) {
    const deleted = await prisma.$executeRaw`
      DELETE FROM "OperationalEvent" WHERE id IN (
        SELECT id FROM "OperationalEvent"
        WHERE "createdAt" < (now() AT TIME ZONE 'UTC') - make_interval(days => ${days}::int)
          AND NOT coalesce(payload ? 'postId', false)
          AND NOT ("source" = 'TOKEN_REFRESH' AND "level" = 'ERROR')
        ORDER BY "createdAt"
        LIMIT ${batchSize}
        FOR UPDATE SKIP LOCKED
      )`;
    total += deleted;
    if (deleted < batchSize) break;
    await new Promise((resolve) => setTimeout(resolve, pauseMs));
  }
  return total;
}

/** Starts the hourly cleanup if it is enabled. Returns a function that stops it. */
export function startEventCleanup(): () => void {
  const days = eventRetentionDays();
  if (days === null) return () => {};

  let running = false;
  async function run(days: number) {
    if (running) return;
    running = true;
    try {
      const deleted = await deleteOldEvents({ days });
      if (deleted > 0)
        console.log(`[Event cleanup] Deleted ${deleted} events older than ${days} days`);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown error";
      console.error("[Event cleanup] Failed:", message);
    } finally {
      running = false;
    }
  }

  const first = setTimeout(() => void run(days), FIRST_RUN_DELAY_MS);
  const timer = setInterval(() => void run(days), RUN_INTERVAL_MS);
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
