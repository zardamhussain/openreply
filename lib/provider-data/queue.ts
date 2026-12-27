import { createHash } from "node:crypto";
import { Queue } from "bullmq";
import { getRedisConnection } from "@/lib/queue/client";
import type { SnapshotRef } from "./store";

/** Separate from "dm-processing", so refreshes never sit in front of a DM. */
export const REFRESH_QUEUE = "provider-refresh";

let queue: Queue<SnapshotRef> | undefined;
function getRefreshQueue() {
  return (queue ??= new Queue<SnapshotRef>(REFRESH_QUEUE, {
    connection: getRedisConnection(),
    defaultJobOptions: { removeOnComplete: true, removeOnFail: true },
  }));
}

/** Resolves to null if Redis does not answer soon; ioredis would wait forever. */
export function withinASecond<T>(work: Promise<T>): Promise<T | null> {
  return Promise.race([
    work.catch(() => null),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 1_000)),
  ]);
}

/**
 * Ask the worker for a refresh. The job id names the data, and BullMQ ignores
 * an id that is already queued or running, so any number of open tabs and
 * servers share one refresh. False when the queue could not be reached.
 */
export async function requestRefresh(ref: SnapshotRef): Promise<boolean> {
  // Conversation ids may hold characters BullMQ rejects in a job id.
  const key = createHash("sha256").update(ref.key).digest("hex").slice(0, 32);
  const job = await withinASecond(
    getRefreshQueue().add("refresh", ref, {
      jobId: `refresh_${ref.socialAccountId}_${ref.kind}_${key}`,
      // Overview takes many calls. Let someone's open Inbox go first.
      priority: ref.kind === "overview" ? 2 : 1,
    })
  );
  return job !== null;
}
