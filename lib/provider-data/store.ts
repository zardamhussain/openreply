/**
 * Saved Instagram and Zernio answers, in Postgres.
 *
 * Postgres rather than Redis because the foreign key does the clean-up: rows
 * disappear in the same statement that disconnects an account, and a refresh
 * finishing afterwards cannot bring them back. It also survives a Redis restart
 * and lets a new message be merged into a saved thread under a row lock.
 */
import { Prisma } from "@/app/generated/prisma/client";
import type { ConversationListItem } from "@/app/api/instagram/conversations/route";
import { prisma } from "@/lib/db/client";
import type { RefreshErrorCode, SnapshotKind } from "./freshness";
import {
  addMessage,
  latestTime,
  type SavedMessage,
  type ThreadSnapshot,
} from "./thread";

export interface SnapshotRef {
  workspaceId: string;
  socialAccountId: string;
  kind: SnapshotKind;
  key: string;
}

const PRUNE_THREADS_AFTER_MS = 24 * 60 * 60_000;
const asJson = (value: unknown) => value as Prisma.InputJsonValue;
const uniqueWhere = ({ socialAccountId, kind, key }: SnapshotRef) => ({
  socialAccountId_kind_key: { socialAccountId, kind, key },
});

export function readSnapshot(ref: SnapshotRef) {
  // Not only the unique key: a row is never read for another workspace.
  return prisma.providerSnapshot.findFirst({ where: { ...ref } });
}

/** The account was disconnected while its refresh was running. */
function isAccountGone(error: unknown) {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2003"
  );
}

/** Read and rewrite one row's data with no other writer in between. */
async function updateLocked(
  ref: SnapshotRef,
  change: (
    row: { data: unknown; fetchedAt: Date | null } | null,
    tx: Prisma.TransactionClient
  ) => Promise<void>
) {
  await prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ data: unknown; fetchedAt: Date | null }[]>`
      SELECT "data", "fetchedAt" FROM "ProviderSnapshot"
      WHERE "socialAccountId" = ${ref.socialAccountId}
        AND "workspaceId" = ${ref.workspaceId}
        AND "kind" = ${ref.kind} AND "key" = ${ref.key}
      FOR UPDATE`;
    await change(rows[0] ?? null, tx);
  });
}

/** Save a refresh. False when the account no longer exists. */
export async function saveSnapshot<T>(
  ref: SnapshotRef,
  startedAt: Date,
  merge: (previous: T | null) => T
): Promise<boolean> {
  try {
    await updateLocked(ref, async (row, tx) => {
      const fields = {
        data: asJson(merge((row?.data as T | undefined) ?? null)),
        // The start, not the end: whatever changed during the call is newer.
        fetchedAt: startedAt,
        attemptedAt: new Date(),
        nextAttemptAt: null,
        failures: 0,
        errorCode: null,
        errorMessage: null,
      };
      await tx.providerSnapshot.upsert({
        where: uniqueWhere(ref),
        create: { ...ref, ...fields },
        update: fields,
      });
    });
    return true;
  } catch (error) {
    if (isAccountGone(error)) return false;
    throw error;
  }
}

/** Keep the saved data and note why it could not be refreshed. */
export async function saveFailure(
  ref: SnapshotRef,
  failure: { code: RefreshErrorCode; message: string; nextAttemptAt: Date }
) {
  const fields = {
    attemptedAt: new Date(),
    nextAttemptAt: failure.nextAttemptAt,
    errorCode: failure.code,
    errorMessage: failure.message,
  };
  try {
    await prisma.providerSnapshot.upsert({
      where: uniqueWhere(ref),
      create: { ...ref, ...fields, failures: 1 },
      update: { ...fields, failures: { increment: 1 } },
    });
  } catch (error) {
    if (!isAccountGone(error)) throw error;
  }
}

/** No request was made; the budget has room again at `nextAttemptAt`. */
export async function postponeRefresh(ref: SnapshotRef, nextAttemptAt: Date) {
  try {
    await prisma.providerSnapshot.upsert({
      where: uniqueWhere(ref),
      create: { ...ref, nextAttemptAt },
      update: { nextAttemptAt },
    });
  } catch (error) {
    if (!isAccountGone(error)) throw error;
  }
}

/** Make the next read ask for a refresh, whatever the age of the data. */
export async function invalidateSnapshot(
  ref: SnapshotRef,
  { skipBackoff = false } = {}
) {
  await prisma.providerSnapshot.updateMany({
    where: { ...ref },
    data: {
      invalidatedAt: new Date(),
      ...(skipBackoff ? { nextAttemptAt: null } : {}),
    },
  });
}

/** Drop saved threads that left the conversation list a while ago. */
export async function pruneThreads(ref: SnapshotRef, listedIds: string[]) {
  await prisma.providerSnapshot.deleteMany({
    where: {
      workspaceId: ref.workspaceId,
      socialAccountId: ref.socialAccountId,
      kind: "thread",
      key: { notIn: listedIds },
      updatedAt: { lt: new Date(Date.now() - PRUNE_THREADS_AFTER_MS) },
    },
  });
}

/** Whether a conversation id belongs to this account, as far as we know. */
export async function isKnownThread(ref: SnapshotRef) {
  const list = await readSnapshot({ ...ref, kind: "conversations", key: "" });
  if (!list?.data) return true;
  const conversations = list.data as unknown as ConversationListItem[];
  return (
    conversations.some((c) => c.id === ref.key) ||
    (await readSnapshot(ref)) !== null
  );
}

export interface InboxChange {
  workspaceId: string;
  socialAccountId: string;
  provider: "META" | "ZERNIO";
  contactId: string;
  conversationId?: string;
  /** Absent when only "something changed" is known. */
  message?: Omit<SavedMessage, "local">;
  /** Whether `message.createdTime` is the provider's own time. */
  hasProviderTime?: boolean;
  deletedMessageId?: string;
}

/**
 * Put a message just sent or received into the saved Inbox, and mark both the
 * list and the thread for a refresh. Costs no provider call, so it is safe to
 * run for every webhook however busy the account is.
 */
export async function applyInboxChange(change: InboxChange) {
  const { workspaceId, socialAccountId, contactId, message } = change;
  const listRef: SnapshotRef = {
    workspaceId,
    socialAccountId,
    kind: "conversations",
    key: "",
  };
  let threadId = change.conversationId;

  await updateLocked(listRef, async (row, tx) => {
    if (!row) return;
    const list = (row.data as ConversationListItem[] | null) ?? [];
    const conversation = list.find(
      (c) => c.contact.id === contactId || c.id === change.conversationId
    );
    // The list's own id is the one threads are saved under.
    if (conversation) threadId = conversation.id;
    const updated: ConversationListItem | undefined = conversation &&
      message && {
        ...conversation,
        updatedTime: message.createdTime,
        // Zernio's list never says who wrote the last message, so its preview
        // stays absent rather than coming and going.
        ...(change.provider === "META"
          ? {
              lastMessage: {
                text: message.text,
                fromMe: message.fromMe,
                createdTime: message.createdTime,
              },
            }
          : {}),
      };
    await tx.providerSnapshot.update({
      where: uniqueWhere(listRef),
      data: {
        invalidatedAt: new Date(),
        ...(updated
          ? { data: asJson([updated, ...list.filter((c) => c !== conversation)]) }
          : {}),
      },
    });
  });

  if (!threadId) return;
  const threadRef: SnapshotRef = { ...listRef, kind: "thread", key: threadId };
  await updateLocked(threadRef, async (row, tx) => {
    if (!row) return;
    let thread = row.data as ThreadSnapshot | null;
    if (thread && change.deletedMessageId) {
      thread = {
        ...thread,
        messages: thread.messages.filter((m) => m.id !== change.deletedMessageId),
      };
    }
    if (thread && message) {
      thread = addMessage(thread, { ...message, local: Date.now() });
      // A guessed time could make a closed reply window look open.
      if (!message.fromMe && change.hasProviderTime)
        thread = {
          ...thread,
          lastIncomingAt: latestTime(thread.lastIncomingAt, message.createdTime),
        };
    }
    await tx.providerSnapshot.update({
      where: uniqueWhere(threadRef),
      data: {
        invalidatedAt: new Date(),
        ...(thread ? { data: asJson(thread) } : {}),
      },
    });
  });
}
