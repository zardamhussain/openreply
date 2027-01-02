/** Worker side: call the provider once, save the answer or the failure. */
import type { SocialAccount } from "@/app/generated/prisma/client";
import type { ConversationListItem } from "@/app/api/instagram/conversations/route";
import { prisma } from "@/lib/db/client";
import {
  createInstagramContext,
  getConversationMessages,
  getConversations,
  MetaApiError,
  RateLimitError,
  TokenExpiredError,
  type InstagramContext,
} from "@/lib/instagram/provider";
import { failureOf } from "@/lib/provider-errors/failure";
import { failureSummary } from "@/lib/provider-errors/describe";
import { reserveRefreshBudget, type RefreshCost } from "./budget";
import { isDue, type SnapshotKind } from "./freshness";
import { fetchOverview, type OverviewSnapshot } from "./overview";
import {
  postponeRefresh,
  pruneThreads,
  readSnapshot,
  saveFailure,
  saveSnapshot,
  type SnapshotRef,
} from "./store";
import { latestTime, mergeThread, type ThreadSnapshot } from "./thread";

const REFRESH_TIMEOUT_MS = 120_000;
const RETRY_MS = 30_000;
const MAX_RETRY_MS = 15 * 60_000;
const EXPIRED_RETRY_MS = 5 * 60_000;

const COST: Record<SnapshotKind, RefreshCost> = {
  conversations: { main: 1 },
  thread: { main: 1 },
  // Zernio lists 25 posts; each has an insights call. Plus follower history.
  overview: { main: 2, analytics: 25 },
};

const FALLBACK_MESSAGE: Record<SnapshotKind, string> = {
  conversations: "Failed to load conversations",
  thread: "Failed to load messages",
  overview: "Failed to load Instagram overview",
};

async function fetchConversations(
  context: InstagramContext,
  account: SocialAccount
): Promise<ConversationListItem[]> {
  const raw = await getConversations({
    context,
    igUserId: account.platformUserId,
  });
  return raw.map((c) => {
    const contact =
      c.participants?.data.find((p) => p.id !== account.platformUserId) ?? null;
    const last = c.messages?.data?.[0] ?? null;
    return {
      id: c.id,
      detailsUnavailable: c.detailsUnavailable,
      contact: { id: contact?.id ?? "", username: contact?.username ?? null },
      updatedTime: c.updated_time ?? null,
      lastMessage: last
        ? {
            text: last.message ?? "",
            fromMe: last.from?.id === account.platformUserId,
            createdTime: last.created_time ?? null,
          }
        : null,
    };
  });
}

async function fetchThread(
  context: InstagramContext,
  account: SocialAccount,
  conversationId: string
): Promise<ThreadSnapshot> {
  const raw = await getConversationMessages({ context, conversationId });
  const isMine = (id?: string) => id === account.platformUserId;
  return {
    // The API returns newest-first; reverse to read top-to-bottom.
    messages: raw
      .map((m) => ({
        id: m.id,
        text: m.message ?? "",
        fromMe: isMine(m.from?.id),
        fromUsername: m.from?.username ?? null,
        createdTime: m.created_time ?? null,
      }))
      .reverse(),
    // Only a message with a known sender counts towards the reply window.
    lastIncomingAt: raw
      .filter((m) => m.from?.id && !isMine(m.from.id))
      .reduce<string | null>(
        (latest, m) => latestTime(latest, m.created_time ?? null),
        null
      ),
  };
}

function withTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("Provider refresh timed out")),
        REFRESH_TIMEOUT_MS
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

function describeFailure(
  error: unknown,
  kind: SnapshotKind,
  username: string,
  failures: number
) {
  const inMs = (ms: number) => new Date(Date.now() + ms);
  if (error instanceof TokenExpiredError)
    return {
      code: "EXPIRED" as const,
      message: `@${username} session expired. Reconnect it in Settings or switch accounts.`,
      nextAttemptAt: inMs(EXPIRED_RETRY_MS),
    };
  const backoff = Math.min(RETRY_MS * 2 ** Math.min(failures, 10), MAX_RETRY_MS);
  if (error instanceof RateLimitError) {
    const after = "retryAfterMs" in error ? Number(error.retryAfterMs) || 0 : 0;
    return {
      code: "RATE_LIMITED" as const,
      message: "Instagram is limiting requests right now. Trying again soon.",
      nextAttemptAt: inMs(Math.max(after, backoff, 60_000)),
    };
  }
  return {
    code: "PROVIDER" as const,
    message:
      kind !== "overview" && error instanceof MetaApiError
        ? error.failure
          ? failureSummary(error.failure)
          : error.message
        : FALLBACK_MESSAGE[kind],
    nextAttemptAt: inMs(backoff),
  };
}

/** Resolves to a time when the budget had no room and it should run then. */
export async function runRefresh(ref: SnapshotRef): Promise<Date | null> {
  const account = await prisma.socialAccount.findFirst({
    where: {
      id: ref.socialAccountId,
      workspaceId: ref.workspaceId,
      platform: "INSTAGRAM",
    },
  });
  if (!account) return null;
  const row = await readSnapshot(ref);
  // Another refresh may have finished between the request and now.
  if (!isDue(row, ref.kind, account.updatedAt)) return null;

  try {
    const context = await createInstagramContext(account);
    const retryAt = await reserveRefreshBudget(context, COST[ref.kind]);
    if (retryAt) {
      await postponeRefresh(ref, retryAt);
      return retryAt;
    }

    const startedAt = new Date();
    if (ref.kind === "conversations") {
      const list = await withTimeout(fetchConversations(context, account));
      if (await saveSnapshot(ref, startedAt, () => list))
        await pruneThreads(ref, list.map((c) => c.id));
    } else if (ref.kind === "thread") {
      const thread = await withTimeout(fetchThread(context, account, ref.key));
      await saveSnapshot<ThreadSnapshot>(ref, startedAt, (previous) =>
        mergeThread(thread, previous)
      );
    } else {
      const overview = await withTimeout(
        fetchOverview({
          context,
          account,
          max: Number(ref.key),
          previous: (row?.data as unknown as OverviewSnapshot | null) ?? null,
        })
      );
      await saveSnapshot(ref, startedAt, () => overview);
    }
  } catch (error) {
    console.error(
      `[Provider Refresh] ${ref.kind} failed for account ${ref.socialAccountId}:`,
      error instanceof Error ? error.message : "Unknown error",
      failureOf(error) ?? ""
    );
    await saveFailure(
      ref,
      describeFailure(error, ref.kind, account.username, row?.failures ?? 0)
    );
  }
  return null;
}
