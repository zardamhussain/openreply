import { sweepReels } from "@/lib/polling/reels";
import { createDMWorker } from "@/lib/queue/dm-worker";
import { recordWorkerHeartbeat } from "@/lib/ops/worker-health";
import { reconcileComments } from "@/lib/polling/comment-reconciler";
import { writeSweepFailures } from "@/lib/polling/sweep-failures";
import { startEventCleanup } from "@/lib/ops/event-cleanup";
import { attachPendingNextReels } from "@/lib/automation/attach-next-reel";
import { startPostWorker } from "@/lib/posts/worker";
import { startRefreshWorker } from "@/lib/provider-data/worker";
import os from "node:os";

const worker = createDMWorker();
const posts = startPostWorker();
const refreshes = startRefreshWorker();
const startedAt = new Date().toISOString();
const HEARTBEAT_INTERVAL_MS = 30_000;
// Polling safety net for comments that webhooks miss. Runs in the worker because
// it must fire every few minutes and Vercel's free crons only run once a day.
// Every minute it checks the posts that are due, within its share of the limit.
const SWEEP_INTERVAL_MS = 60_000;
const NEXT_REEL_INTERVAL_MS = 5 * 60_000;

console.log("[DM Worker] Started");

async function heartbeat() {
  try {
    await recordWorkerHeartbeat({
      pid: process.pid,
      hostname: os.hostname(),
      startedAt,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("[DM Worker] Heartbeat failed:", message);
  }
}

void heartbeat();
const heartbeatTimer = setInterval(() => void heartbeat(), HEARTBEAT_INTERVAL_MS);

async function attachNextReels() {
  try {
    const attached = await attachPendingNextReels();
    if (attached.bound > 0 || attached.failedAccounts > 0) {
      console.log("[DM Worker] Next-reel attachment:", attached);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("[DM Worker] Next-reel attachment failed:", message);
  }
}

let sweeping = false;
async function sweep() {
  if (sweeping) return;
  sweeping = true;
  try {
    await reconcileComments();
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("[DM Worker] Comment reconciliation failed:", message);
  } finally {
    sweeping = false;
  }
}

// Kick off one run shortly after boot, then on a fixed interval.
setTimeout(() => void attachNextReels().then(sweep), 10_000);
const nextReelTimer = setInterval(() => void attachNextReels(), NEXT_REEL_INTERVAL_MS);
const sweepTimer = setInterval(() => void sweep(), SWEEP_INTERVAL_MS);
const reelTimer = setInterval(
  () => void sweepReels().catch(() => console.warn("Reel sweep failed")),
  SWEEP_INTERVAL_MS,
);
// Does nothing unless OPERATIONAL_EVENT_CLEANUP_ENABLED is "true".
const stopEventCleanup = startEventCleanup();

async function shutdown(signal: string) {
  console.log(`[DM Worker] ${signal} received, closing worker`);
  clearInterval(heartbeatTimer);
  clearInterval(nextReelTimer);
  clearInterval(sweepTimer);
  clearInterval(reelTimer);
  stopEventCleanup();
  // Before the slower closes, so repeats counted since the last write survive.
  await writeSweepFailures({ force: true });
  await Promise.all([worker.close(), posts.close(), refreshes.close()]);
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
