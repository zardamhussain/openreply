import type { WebhookEntry } from "@/lib/meta/webhook";
import { applyInboxChange } from "./store";

/**
 * Show what a webhook just reported in the saved Inbox. Runs after the
 * automation jobs are queued, and never throws: a failed webhook is delivered
 * again, which must not happen because a cached copy could not be updated.
 */
export async function applyWebhookToInbox(
  entries: WebhookEntry[],
  accounts: Map<string, { id: string; workspaceId: string }>,
  provider: "META" | "ZERNIO"
) {
  for (const entry of entries) {
    const account = accounts.get(entry.id);
    if (!account) continue;
    for (const event of entry.messaging ?? []) {
      const { message } = event;
      if (!message && !event.postback) continue;
      const contactId =
        event.sender?.id === entry.id ? event.recipient?.id : event.sender?.id;
      if (!contactId) continue;
      const text = message?.text?.trim();
      const isIncomingText =
        text &&
        message?.mid &&
        !message.is_echo &&
        !message.is_deleted &&
        !message.is_unsupported &&
        event.sender?.id !== entry.id;
      try {
        await applyInboxChange({
          workspaceId: account.workspaceId,
          socialAccountId: account.id,
          provider,
          contactId,
          conversationId: event.conversationId,
          deletedMessageId: message?.is_deleted ? message.mid : undefined,
          hasProviderTime: event.timestamp !== undefined,
          message: isIncomingText
            ? {
                id: message.mid!,
                text,
                fromMe: false,
                fromUsername: null,
                createdTime: new Date(event.timestamp ?? Date.now()).toISOString(),
              }
            : undefined,
        });
      } catch (error) {
        console.error(
          "[Provider Data] Inbox update failed:",
          error instanceof Error ? error.message : "Unknown error"
        );
      }
    }
  }
}
