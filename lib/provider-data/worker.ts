import { DelayedError, Worker, type Job } from "bullmq";
import { getRedisConnection } from "@/lib/queue/client";
import { REFRESH_QUEUE } from "./queue";
import { runRefresh } from "./refresh";
import type { SnapshotRef } from "./store";

// Then wait for a page to ask again: nobody may be looking any more.
const MAX_POSTPONES = 5;

/**
 * The comment sweep can use up an account's limit within seconds of each new
 * minute, so a postponed refresh runs as the next one starts instead of waiting
 * for a page to ask. The delayed job keeps its id, so it still counts as the
 * one refresh of its kind.
 */
export async function processRefreshJob(job: Job<SnapshotRef>, token?: string) {
  const retryAt = await runRefresh(job.data);
  if (!retryAt || job.attemptsStarted > MAX_POSTPONES) return;
  await job.moveToDelayed(retryAt.getTime(), token);
  throw new DelayedError();
}

export function startRefreshWorker() {
  const worker = new Worker<SnapshotRef>(
    REFRESH_QUEUE,
    processRefreshJob,
    { connection: getRedisConnection(), concurrency: 4 }
  );
  worker.on("error", () =>
    console.error("[Provider Refresh] Queue connection error")
  );
  worker.on("failed", (_job, error) =>
    console.error("[Provider Refresh] Job failed:", error.message)
  );
  return worker;
}
