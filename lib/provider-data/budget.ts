import type { InstagramContext } from "@/lib/instagram/provider";
import { takeZernioCalls } from "@/lib/zernio/rate-window";

/**
 * The part of Zernio's limit page refreshes may use: 20 of 60 requests a minute.
 * The comment sweep has a share of its own, and the two together are held to
 * half of the limit (see rate-window.ts).
 */
const REFRESH_SHARE = 1 / 3;

export interface RefreshCost {
  main: number;
  analytics?: number;
}

/** Null when the refresh may run now, otherwise when to try again. */
export async function reserveRefreshBudget(
  context: InstagramContext,
  cost: RefreshCost,
  now = Date.now()
): Promise<Date | null> {
  // Instagram's own limits are far higher and not per minute. A rate-limit
  // answer from it backs the refresh off instead.
  if (context.provider !== "ZERNIO") return null;
  return takeZernioCalls({
    apiKey: context.apiKey,
    purpose: "refresh",
    ...cost,
    share: REFRESH_SHARE,
    now,
  });
}
