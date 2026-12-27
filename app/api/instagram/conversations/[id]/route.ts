import { NextRequest, NextResponse } from "next/server";
import { getCurrentWorkspaceId } from "@/lib/auth";
import { getWorkspaceInstagramAccount } from "@/lib/instagram-accounts";
import type { Freshness } from "@/lib/provider-data/freshness";
import { isKnownThread, type SnapshotRef } from "@/lib/provider-data/store";
import {
  messagingWindow,
  type MessagingWindow,
  type ThreadSnapshot,
} from "@/lib/provider-data/thread";
import { loadSaved } from "@/lib/provider-data/view";

export interface ThreadMessage {
  id: string;
  text: string;
  fromMe: boolean;
  fromUsername: string | null;
  createdTime: string | null;
}

export interface ThreadResponse {
  messages: ThreadMessage[];
  /** For information. Instagram still decides when a message is sent. */
  messagingWindow: MessagingWindow;
  freshness: Freshness;
}

type RouteProps = { params: Promise<{ id: string }> };

// Message history for a single conversation (20 most recent, chronological).
export async function GET(request: NextRequest, { params }: RouteProps) {
  const workspaceId = await getCurrentWorkspaceId();
  if (!workspaceId) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 }
    );
  }

  const { id: conversationId } = await params;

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

  const ref: SnapshotRef = {
    workspaceId,
    socialAccountId: account.id,
    kind: "thread",
    key: conversationId,
  };
  if (!(await isKnownThread(ref))) {
    return NextResponse.json(
      { success: false, error: "Conversation not found." },
      { status: 404 }
    );
  }

  const saved = await loadSaved<ThreadSnapshot>(ref, account.updatedAt, {
    force: request.nextUrl.searchParams.get("refresh") === "1",
  });
  if (saved.status !== "ready") {
    const pending = saved.status === "pending";
    return NextResponse.json(
      { success: false, pending, error: saved.message },
      { status: pending ? 202 : 500 }
    );
  }

  const data: ThreadResponse = {
    messages: saved.data.messages.map(
      ({ id, text, fromMe, fromUsername, createdTime }) => ({
        id,
        text,
        fromMe,
        fromUsername,
        createdTime,
      })
    ),
    messagingWindow: messagingWindow(saved.data, saved.freshness),
    freshness: saved.freshness,
  };
  return NextResponse.json({ success: true, data });
}
