/**
 * Comment sweep failures, written to OperationalEvent without the repeats.
 *
 * The sweep checks every campaign every few minutes, so one rate-limited
 * account used to add a row per campaign per sweep: tens of thousands a day,
 * all saying the same thing. Failures are grouped here by account and error. A
 * new one is written at the end of the sweep that hit it; while it continues,
 * one row an hour says how often it happened and which campaigns it hit.
 */

import { prisma } from "@/lib/db/client";
import {
  classifyFailure,
  failureCodes,
  type ProviderFailure,
} from "@/lib/provider-errors/failure";

const REPEAT_INTERVAL_MS = 60 * 60_000;

interface SweepFailure {
  workspaceId: string;
  accountId: string;
  username: string;
  campaignId: string;
  error: string;
  failure?: ProviderFailure;
}

interface FailureGroup {
  workspaceId: string;
  accountId: string;
  username: string;
  error: string;
  /** The first answer of this group. */
  failure?: ProviderFailure;
  /** When this group last produced a row; 0 if it never has. */
  writtenAt: number;
  /** Failures since that row. */
  failures: number;
  campaignIds: Set<string>;
  since: Date;
}

const groups = new Map<string, FailureGroup>();

/** The same failure on another post must land in the same group. */
function withoutIds(error: string): string {
  return error.replace(/^Comments \S+: /, "Comments: ").replace(/\d{6,}/g, "#");
}

export function noteSweepFailure({
  workspaceId,
  accountId,
  username,
  campaignId,
  error,
  failure,
}: SweepFailure): void {
  // Grouped by the codes. The provider's text and trace ID can differ each time.
  const kind =
    withoutIds(error) +
    (failure
      ? ` [${[classifyFailure(failure), failureCodes(failure)].filter(Boolean).join(" · ")}]`
      : "");
  const key = JSON.stringify([workspaceId, accountId, kind]);
  let group = groups.get(key);
  if (!group) {
    group = {
      workspaceId,
      accountId,
      username,
      error: kind,
      failure,
      writtenAt: 0,
      failures: 0,
      campaignIds: new Set(),
      since: new Date(),
    };
    groups.set(key, group);
  }
  if (group.failures === 0) group.since = new Date();
  group.failures += 1;
  group.campaignIds.add(campaignId);
}

/** Writes each group that is new or an hour past its last row; `force` writes all. */
export async function writeSweepFailures({ force = false } = {}): Promise<void> {
  const now = Date.now();
  for (const [key, group] of groups) {
    if (!force && now - group.writtenAt < REPEAT_INTERVAL_MS) continue;
    if (group.failures === 0) {
      groups.delete(key);
      continue;
    }

    // Reset before the write: another sweep may add to the group meanwhile.
    const { failures, campaignIds, since, writtenAt } = group;
    group.failures = 0;
    group.campaignIds = new Set();
    group.writtenAt = now;
    try {
      await prisma.operationalEvent.create({
        data: {
          workspaceId: group.workspaceId,
          source: "SYSTEM",
          level: "WARNING",
          message: `Comment sweep failing on @${group.username}: ${group.error}${group.failure?.message ? ` ${group.failure.message}` : ""} (${failures} times, ${campaignIds.size} campaigns)`,
          payload: {
            accountId: group.accountId,
            error: group.error,
            ...(group.failure
              ? {
                  reason: classifyFailure(group.failure),
                  failure: { ...group.failure },
                }
              : {}),
            failures,
            since: since.toISOString(),
            campaignIds: [...campaignIds],
          },
        },
      });
    } catch {
      // Keep the count so the next sweep reports it.
      group.failures += failures;
      for (const id of campaignIds) group.campaignIds.add(id);
      group.since = since;
      group.writtenAt = writtenAt;
    }
  }
}
