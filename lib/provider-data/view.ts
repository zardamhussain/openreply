/** What the API routes use: saved data now, and a refresh behind it if due. */
import { getWorkerHealth } from "@/lib/ops/worker-health";
import {
  describeFreshness,
  isDue,
  mayForce,
  type Freshness,
  type RefreshErrorCode,
} from "./freshness";
import { requestRefresh, withinASecond } from "./queue";
import { invalidateSnapshot, readSnapshot, type SnapshotRef } from "./store";

const FIRST_LOAD_WAIT_MS = 15_000;
const POLL_MS = 300;

export type SavedView<T> =
  | { status: "ready"; data: T; freshness: Freshness }
  | { status: "error"; code: RefreshErrorCode; message: string }
  /** Nothing saved yet and the refresh is still running. */
  | { status: "pending"; message: string };

/**
 * Read saved data. Only when there is none at all does this wait for the
 * refresh, so a first visit gets its answer in one request.
 */
export async function loadSaved<T>(
  ref: SnapshotRef,
  accountUpdatedAt: Date,
  { force = false, waitMs = FIRST_LOAD_WAIT_MS } = {}
): Promise<SavedView<T>> {
  let row = await readSnapshot(ref);
  if (force && mayForce(row)) {
    await invalidateSnapshot(ref, { skipBackoff: true });
    row = await readSnapshot(ref);
  }

  const deadline = Date.now() + waitMs;
  let reachable = true;
  let requestedAt = 0;
  while (true) {
    // Ask again now and then: a job postponed by the rate budget has ended.
    if (
      isDue(row, ref.kind, accountUpdatedAt) &&
      Date.now() - requestedAt > 2_000
    ) {
      requestedAt = Date.now();
      reachable = await requestRefresh(ref);
    }
    const freshness = describeFreshness(row, ref.kind, accountUpdatedAt);
    if (row?.fetchedAt)
      return { status: "ready", data: row.data as T, freshness };
    if (freshness.error && !freshness.refreshing)
      return { status: "error", ...freshness.error };
    if (!reachable || Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    row = await readSnapshot(ref);
  }

  const health = reachable ? await withinASecond(getWorkerHealth()) : null;
  if (!health?.healthy)
    return {
      status: "error",
      code: "PROVIDER",
      message:
        "Instagram data cannot load because the background worker is not running.",
    };
  return {
    status: "pending",
    message: "Instagram is taking longer than usual. Still loading.",
  };
}
