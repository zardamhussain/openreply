/**
 * When saved provider data is out of date, and what to tell the user about it.
 * Pure functions: the same rules decide whether a page asks for a refresh and
 * whether the worker still needs to run it.
 */
export type SnapshotKind = "overview" | "conversations" | "thread";
export type RefreshErrorCode = "EXPIRED" | "RATE_LIMITED" | "PROVIDER";

export const MAX_AGE_MS: Record<SnapshotKind, number> = {
  overview: 15 * 60_000,
  // New messages arrive by webhook and invalidate these at once. The age only
  // catches what no webhook reports, such as replies typed in Instagram.
  conversations: 60_000,
  thread: 60_000,
};

/** Shortest gap between refreshes a user can force. */
const MANUAL_GAP_MS = 10_000;

export interface Freshness {
  /** When the data shown was fetched. Null if it never was. */
  updatedAt: string | null;
  refreshing: boolean;
  /** Why the last refresh failed, if it did. */
  error: { code: RefreshErrorCode; message: string } | null;
}

export interface SnapshotState {
  fetchedAt: Date | null;
  attemptedAt: Date | null;
  invalidatedAt: Date | null;
  nextAttemptAt: Date | null;
  errorCode: string | null;
  errorMessage: string | null;
}

export function isStale(
  row: SnapshotState | null,
  kind: SnapshotKind,
  now = Date.now()
) {
  if (!row?.fetchedAt) return true;
  const fetchedAt = row.fetchedAt.getTime();
  return (
    now - fetchedAt >= MAX_AGE_MS[kind] ||
    (row.invalidatedAt !== null && row.invalidatedAt.getTime() >= fetchedAt)
  );
}

/** Reconnecting changes the account row, which voids what failed before it. */
function currentError(row: SnapshotState | null, accountUpdatedAt: Date) {
  if (!row?.errorCode || !row.attemptedAt) return null;
  if (row.errorCode !== "RATE_LIMITED" && accountUpdatedAt > row.attemptedAt)
    return null;
  return {
    code: row.errorCode as RefreshErrorCode,
    message: row.errorMessage ?? "Failed to refresh",
  };
}

export function isDue(
  row: SnapshotState | null,
  kind: SnapshotKind,
  accountUpdatedAt: Date,
  now = Date.now()
) {
  if (!isStale(row, kind, now)) return false;
  if (!row?.nextAttemptAt || row.nextAttemptAt.getTime() <= now) return true;
  return row.errorCode !== null && !currentError(row, accountUpdatedAt);
}

export function describeFreshness(
  row: SnapshotState | null,
  kind: SnapshotKind,
  accountUpdatedAt: Date,
  now = Date.now()
): Freshness {
  const error = currentError(row, accountUpdatedAt);
  const backingOff =
    error !== null && (row?.nextAttemptAt?.getTime() ?? 0) > now;
  return {
    updatedAt: row?.fetchedAt?.toISOString() ?? null,
    refreshing: isStale(row, kind, now) && !backingOff,
    error,
  };
}

/** A forced refresh skips the backoff, except where it would hit a limit. */
export function mayForce(row: SnapshotState | null, now = Date.now()) {
  if (!row?.attemptedAt) return false;
  if (now - row.attemptedAt.getTime() < MANUAL_GAP_MS) return false;
  const waiting = (row.nextAttemptAt?.getTime() ?? 0) > now;
  return !waiting || (row.errorCode !== null && row.errorCode !== "RATE_LIMITED");
}
