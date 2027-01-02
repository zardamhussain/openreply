import { NextRequest, NextResponse } from "next/server";
import { getCurrentWorkspaceId } from "@/lib/auth";
import { getWorkspaceInstagramAccount } from "@/lib/instagram-accounts";
import {
  sendDirectMessage,
  MetaApiError,
} from "@/lib/instagram/provider";
import { createInstagramContext } from "@/lib/instagram/provider";
import type { Freshness } from "@/lib/provider-data/freshness";
import { requestRefresh } from "@/lib/provider-data/queue";
import { applyInboxChange } from "@/lib/provider-data/store";
import { loadSaved } from "@/lib/provider-data/view";
import { ZernioDeliveryUnconfirmedError } from "@/lib/zernio/client";
import { failureOf } from "@/lib/provider-errors/failure";

export interface ConversationListItem {
  id: string;
  detailsUnavailable?: boolean;
  contact: { id: string; username: string | null };
  updatedTime: string | null;
  lastMessage: {
    text: string;
    fromMe: boolean;
    createdTime: string | null;
  } | null;
}

export interface ConversationsResponse {
  conversations: ConversationListItem[];
  account: { id: string; username: string; instagramId: string };
  freshness: Freshness;
}

// List the account's DM conversations for the inbox.
export async function GET(request: NextRequest) {
  const workspaceId = await getCurrentWorkspaceId();
  if (!workspaceId) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 }
    );
  }

  const account = await getWorkspaceInstagramAccount(
    workspaceId,
    request.nextUrl.searchParams.get("instagramAccountId")
  );
  if (!account) {
    return NextResponse.json(
      { success: false, error: "Instagram account not connected." },
      { status: 400 }
    );
  }

  const saved = await loadSaved<ConversationListItem[]>(
    { workspaceId, socialAccountId: account.id, kind: "conversations", key: "" },
    account.updatedAt,
    { force: request.nextUrl.searchParams.get("refresh") === "1" }
  );
  if (saved.status !== "ready") {
    const pending = saved.status === "pending";
    return NextResponse.json(
      { success: false, pending, error: saved.message },
      { status: pending ? 202 : 500 }
    );
  }

  const data: ConversationsResponse = {
    conversations: saved.data,
    account: {
      id: account.id,
      username: account.username,
      instagramId: account.platformUserId,
    },
    freshness: saved.freshness,
  };
  return NextResponse.json({ success: true, data });
}

// Send a direct message reply.
export async function POST(request: NextRequest) {
  const workspaceId = await getCurrentWorkspaceId();
  if (!workspaceId) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 }
    );
  }

  let body: {
    instagramAccountId?: string;
    recipientId?: string;
    text?: string;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { success: false, error: "Invalid request body" },
      { status: 400 }
    );
  }

  const text = body.text?.trim();
  if (!body.recipientId || !text) {
    return NextResponse.json(
      { success: false, error: "A recipient and message are required." },
      { status: 400 }
    );
  }

  const account = await getWorkspaceInstagramAccount(
    workspaceId,
    body.instagramAccountId ?? null
  );
  if (!account) {
    return NextResponse.json(
      { success: false, error: "Instagram account not connected." },
      { status: 400 }
    );
  }

  // Always decided by Instagram at this moment, never by saved data: only it
  // knows whether the 24-hour messaging window is still open.
  const { recipientId } = body;
  const updateSavedInbox = async (messageId?: string) => {
    const ref = { workspaceId, socialAccountId: account.id };
    await applyInboxChange({
      ...ref,
      provider: account.provider,
      contactId: recipientId,
      message: messageId
        ? {
            id: messageId,
            text,
            fromMe: true,
            fromUsername: null,
            createdTime: new Date().toISOString(),
          }
        : undefined,
    });
    await requestRefresh({ ...ref, kind: "conversations", key: "" });
  };

  try {
    const accessToken = await createInstagramContext(account);
    const result = await sendDirectMessage({
      context: accessToken,
      instagramAccountId: account.platformUserId,
      userId: recipientId,
      message: text,
    });
    // The message is out. Failing here would invite sending it twice.
    await updateSavedInbox(result.message_id).catch((err) =>
      console.error("[Conversations] Saved inbox not updated:", err)
    );
    return NextResponse.json({ success: true, data: result });
  } catch (err) {
    console.error(
      "[Conversations] Send error:",
      err instanceof Error ? `${err.name}: ${err.message}` : "Unknown error",
      failureOf(err) ?? ""
    );
    // It may have arrived after all, so have the thread checked.
    if (err instanceof ZernioDeliveryUnconfirmedError)
      await updateSavedInbox().catch(() => {});
    // Surface Meta's own message — the common case is the 24-hour messaging
    // window having closed, which the user needs to see explicitly.
    const message =
      err instanceof MetaApiError ? err.message : "Failed to send message";
    return NextResponse.json(
      {
        success: false,
        error: message,
        failure: failureOf(err),
        deliveryUnconfirmed: err instanceof ZernioDeliveryUnconfirmedError,
      },
      { status: 502 }
    );
  }
}
