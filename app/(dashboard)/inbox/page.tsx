"use client";

/**
 * Inbox
 *
 * Instagram DM conversations for the selected account, with live message
 * history and a reply composer. Messages come from the copy saved on the server
 * (Meta only exposes the 20 most recent per thread), which webhooks, replies and
 * background refreshes keep current.
 * Sending is subject to Instagram's 24-hour messaging window — Meta's error is
 * surfaced verbatim when it applies.
 */

import type { Locale } from "@/lib/i18n";
import { useI18n } from "@/lib/i18n/provider";
import { useCallback, useEffect, useRef, useState } from "react";
import AccountSelect, { type AccountOption } from "@/components/account-select";
import { pickInboxAccount } from "@/lib/inbox-account";
import { describeDelivery } from "@/lib/provider-errors/describe";
import { failureCodes } from "@/lib/provider-errors/failure";
import RefreshStatus from "@/components/refresh-status";
import { readCache, writeCache } from "@/lib/client-cache";
import type { Freshness } from "@/lib/provider-data/freshness";
import type { ConversationListItem } from "@/app/api/instagram/conversations/route";
import type {
  ThreadMessage,
  ThreadResponse,
} from "@/app/api/instagram/conversations/[id]/route";

// Polling reads our own saved copy, not Instagram, so it can be frequent.
const POLL_MS = 5_000;
// While the server is refreshing that copy.
const REFRESHING_POLL_MS = 2_000;
// Cached list/threads are shown instantly on revisit, then revalidated in the
// background.
const CACHE_MAX_AGE_MS = 60_000;
const convCacheKey = (accountId: string) => `inbox:convs:${accountId}`;
const msgCacheKey = (accountId: string, conversationId: string) =>
  `inbox:msgs:${accountId}:${conversationId}`;

function formatTime(iso: string | null, locale: Locale): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  return sameDay
    ? d.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" })
    : d.toLocaleDateString(locale, { month: "short", day: "numeric" });
}

export default function InboxPage() {
  const { t, locale } = useI18n();
  const [accounts, setAccounts] = useState<AccountOption[]>([]);
  // Seed from the last-used account so a revisit can paint the cached
  // conversation list immediately, before the account list even loads.
  const [selectedAccountId, setSelectedAccountId] = useState(() => {
    if (typeof window === "undefined") return "";
    return window.sessionStorage.getItem("inbox:selectedAccount") ?? "";
  });

  const [conversations, setConversations] = useState<ConversationListItem[]>([]);
  const [convLoading, setConvLoading] = useState(true);
  const [convError, setConvError] = useState<string | null>(null);

  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ThreadMessage[]>([]);
  const [threadLoading, setThreadLoading] = useState(false);

  // What the server says about its saved copies. Null until it has one.
  const [convFreshness, setConvFreshness] = useState<Freshness | null>(null);
  const [threadInfo, setThreadInfo] = useState<Omit<ThreadResponse, "messages"> | null>(null);
  const [threadError, setThreadError] = useState<string | null>(null);

  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  const conversationRequests = useRef(new Set<string>());
  // The account on screen, so a slow reply for the previous one is not shown.
  const shownAccount = useRef(selectedAccountId);
  // The thread on screen, so a slow reply for another one is not shown in it.
  const shownThread = useRef<string | null>(null);

  const active = conversations.find((c) => c.id === activeId) ?? null;

  // Accounts for the selector; default to the first connected account. Uses the
  // lightweight accounts endpoint (one query) rather than the heavy dashboard
  // stats aggregation, so the inbox isn't gated on analytics before it can load.
  useEffect(() => {
    fetch("/api/instagram/accounts")
      .then((r) => r.json())
      .then((payload) => {
        if (!payload.success) return;
        setAccounts(payload.data.instagramAccounts);
        setSelectedAccountId((prev) => pickInboxAccount(payload.data, prev));
      })
      .catch(() => setAccounts([]));
  }, []);

  // Remember the chosen account for the next visit.
  useEffect(() => {
    if (typeof window === "undefined" || !selectedAccountId) return;
    window.sessionStorage.setItem("inbox:selectedAccount", selectedAccountId);
  }, [selectedAccountId]);

  const loadConversations = useCallback(
    async (silent: boolean, refresh = false) => {
      if (!selectedAccountId || conversationRequests.current.has(selectedAccountId)) return;
      conversationRequests.current.add(selectedAccountId);
      if (!silent) setConvLoading(true);
      try {
        const res = await fetch(
          `/api/instagram/conversations?instagramAccountId=${selectedAccountId}${refresh ? "&refresh=1" : ""}`,
          { cache: "no-store" }
        );
        const data = await res.json();
        if (data.success) {
          writeCache(convCacheKey(selectedAccountId), data.data.conversations);
          if (shownAccount.current !== selectedAccountId) return;
          setConversations(data.data.conversations);
          setConvFreshness(data.data.freshness);
          setConvError(null);
        } else if (!data.pending && shownAccount.current === selectedAccountId) {
          // The server fails only when it has nothing saved to show.
          setConvError(data.error ?? "Failed to load conversations");
        }
      } catch {
        if (!silent && shownAccount.current === selectedAccountId)
          setConvError("Failed to load conversations");
      } finally {
        conversationRequests.current.delete(selectedAccountId);
        if (shownAccount.current === selectedAccountId) setConvLoading(false);
      }
    },
    [selectedAccountId]
  );

  // Load + poll conversations for the selected account. A cached list is shown
  // immediately (so revisits are instant) while a fresh copy loads silently.
  useEffect(() => {
    if (!selectedAccountId) return;
    shownAccount.current = selectedAccountId;
    // Reset the open thread when switching accounts. This is an intentional
    // synchronous reset on a dependency change, not derived render state.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setActiveId(null);
    setMessages([]);
    setConvError(null);
    setConvFreshness(null);
    setThreadInfo(null);
    setThreadError(null);
    const cached = readCache<ConversationListItem[]>(
      convCacheKey(selectedAccountId),
      CACHE_MAX_AGE_MS
    );
    if (cached.data) {
      setConversations(cached.data);
      setConvLoading(false);
    } else {
      setConversations([]);
      setConvLoading(true);
    }
    void loadConversations(Boolean(cached.data));
    const timer = window.setInterval(() => void loadConversations(true), POLL_MS);
    return () => window.clearInterval(timer);
  }, [selectedAccountId, loadConversations]);

  useEffect(() => {
    if (!convFreshness?.refreshing) return;
    const timer = window.setTimeout(
      () => void loadConversations(true),
      REFRESHING_POLL_MS
    );
    return () => window.clearTimeout(timer);
  }, [convFreshness, loadConversations]);

  const loadMessages = useCallback(
    async (conversationId: string, silent: boolean, refresh = false) => {
      if (!selectedAccountId) return;
      const isShown = () =>
        shownAccount.current === selectedAccountId &&
        shownThread.current === conversationId;
      if (!silent) setThreadLoading(true);
      try {
        const res = await fetch(
          `/api/instagram/conversations/${encodeURIComponent(conversationId)}?instagramAccountId=${selectedAccountId}${refresh ? "&refresh=1" : ""}`,
          { cache: "no-store" }
        );
        const data = await res.json();
        if (data.success) {
          writeCache(msgCacheKey(selectedAccountId, conversationId), data.data.messages);
          if (!isShown()) return;
          setMessages(data.data.messages);
          setThreadInfo(data.data);
          setThreadError(null);
        } else if (!data.pending && isShown()) {
          setThreadError(data.error ?? "Failed to load messages");
        }
      } catch {
        // keep whatever is shown
      } finally {
        if (!silent && shownAccount.current === selectedAccountId)
          setThreadLoading(false);
      }
    },
    [selectedAccountId]
  );

  // Load + poll the open thread. Cached messages render instantly while a fresh
  // copy loads silently; opening a thread never shows a blank pane on revisit.
  useEffect(() => {
    shownThread.current = activeId;
    if (!activeId || active?.detailsUnavailable) return;
    const cached = readCache<ThreadMessage[]>(
      msgCacheKey(selectedAccountId, activeId),
      CACHE_MAX_AGE_MS
    );
    if (cached.data) {
      // Paint cached messages instantly on thread change; intentional reset.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setMessages(cached.data);
      setThreadLoading(false);
    } else {
      setMessages([]);
      setThreadLoading(true);
    }
    void loadMessages(activeId, Boolean(cached.data));
    const timer = window.setInterval(
      () => void loadMessages(activeId, true),
      POLL_MS
    );
    return () => window.clearInterval(timer);
  }, [activeId, active?.detailsUnavailable, selectedAccountId, loadMessages]);

  useEffect(() => {
    if (!activeId || !threadInfo?.freshness.refreshing) return;
    const timer = window.setTimeout(
      () => void loadMessages(activeId, true),
      REFRESHING_POLL_MS
    );
    return () => window.clearTimeout(timer);
  }, [activeId, threadInfo, loadMessages]);

  async function handleRefresh() {
    await Promise.all([
      loadConversations(true, true),
      activeId && !active?.detailsUnavailable && loadMessages(activeId, true, true),
    ]);
  }

  // Keep the thread pinned to the latest message.
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages]);

  function openConversation(id: string) {
    setActiveId(id);
    setSendError(null);
    if (id !== activeId) setThreadInfo(null);
    setThreadError(null);
    // Paint any cached thread synchronously so the pane never flashes empty
    // or shows the previously open conversation while the fetch runs.
    const cached = readCache<ThreadMessage[]>(msgCacheKey(selectedAccountId, id), CACHE_MAX_AGE_MS);
    setMessages(cached.data ?? []);
    setThreadLoading(!cached.data);
  }

  async function handleSend() {
    const text = draft.trim();
    if (!text || !active?.contact.id || sending) return;
    setSending(true);
    setSendError(null);

    // Optimistically show the reply immediately, then confirm with the server.
    const optimistic: ThreadMessage = {
      id: `optimistic-${Date.now()}`,
      text,
      fromMe: true,
      fromUsername: null,
      createdTime: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, optimistic]);
    setDraft("");

    try {
      const res = await fetch("/api/instagram/conversations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          instagramAccountId: selectedAccountId,
          recipientId: active.contact.id,
          text,
        }),
      });
      const data = await res.json();
      if (data.success) {
        await loadMessages(active.id, true);
        void loadConversations(true);
      } else {
        // Roll the optimistic message back and restore the draft so it's not lost.
        setMessages((prev) => prev.filter((m) => m.id !== optimistic.id));
        setDraft(text);
        const codes = data.failure && failureCodes(data.failure);
        setSendError(
          data.failure
            ? t(describeDelivery({ ...data, errorMessage: data.error }).sentence) +
                (codes ? ` (${codes})` : "")
            : (data.error ?? t("Failed to send message"))
        );
      }
    } catch {
      setMessages((prev) => prev.filter((m) => m.id !== optimistic.id));
      setDraft(text);
      setSendError(t("Failed to send message"));
    } finally {
      setSending(false);
    }
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void handleSend();
    }
  }

  return (
    <div className="space-y-4">
      {accounts.length > 1 && (
        <div className="flex justify-end">
          <AccountSelect
            accounts={accounts}
            value={selectedAccountId}
            onChange={(id) => {
              // Close the thread now, or it is requested once from the new account.
              setActiveId(null);
              setSelectedAccountId(id);
            }}
            includeAll={false}
          />
        </div>
      )}

      <RefreshStatus freshness={convFreshness} onRefresh={handleRefresh} />

      <div className="grid h-[calc(100dvh-13rem)] grid-cols-1 overflow-hidden rounded border border-border sm:grid-cols-[300px_1fr]">
        {/* Conversation list. On mobile it takes the full pane and is hidden
            once a thread is open (ManyChat-style); on sm+ it is always shown. */}
        <div
          className={`min-h-0 flex-col border-b border-border sm:flex sm:border-b-0 sm:border-r ${
            active ? "hidden" : "flex"
          }`}
        >
          <div className="shrink-0 border-b border-border px-4 py-3 text-sm font-semibold text-foreground">
            {t("Conversations")}
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {convLoading || (!convFreshness && !convError && conversations.length === 0) ? (
              <p role="status" className="px-4 py-6 text-sm text-muted">
                {t("Loading from Instagram. The first time can take a little while.")}
              </p>
            ) : convError ? (
              <p className="px-4 py-6 text-sm text-error">{convError === "Failed to load conversations" ? t("Failed to load conversations") : convError}</p>
            ) : conversations.length === 0 ? (
              <p className="px-4 py-6 text-sm text-muted">{t("No conversations yet.")}</p>
            ) : (
              conversations.map((c) => {
                const isActive = c.id === activeId;
                return (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => openConversation(c.id)}
                    className={`block w-full border-b border-border px-4 py-3 text-left ${
                      isActive ? "bg-surface-hover" : "hover:bg-surface-hover"
                    }`}
                  >
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="truncate text-sm font-medium text-foreground">
                        {c.detailsUnavailable ? t("Details unavailable") : `@${c.contact.username ?? "unknown"}`}
                      </span>
                      <span className="shrink-0 text-[11px] text-muted">
                        {formatTime(c.updatedTime, locale)}
                      </span>
                    </div>
                    {c.detailsUnavailable && (
                      <p className="mt-0.5 text-xs text-muted">{t("Instagram could not load this conversation.")}</p>
                    )}
                    {c.lastMessage && (
                      <p className="mt-0.5 truncate text-xs text-muted">
                        {c.lastMessage.fromMe ? t("You: ") : ""}
                        {c.lastMessage.text || t("(no text)")}
                      </p>
                    )}
                  </button>
                );
              })
            )}
          </div>
        </div>

        {/* Thread. On mobile it is only shown once a conversation is open and
            fills the pane; on sm+ it always sits beside the list. */}
        <div
          className={`min-h-0 flex-col ${active ? "flex" : "hidden sm:flex"}`}
        >
          {!active ? (
            <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted">
              {t("Select a conversation to read and reply.")}
            </div>
          ) : (
            <>
              <div className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-3 text-sm font-semibold text-foreground">
                <button
                  type="button"
                  onClick={() => setActiveId(null)}
                  className="-ml-1 rounded px-2 py-1 text-muted hover:text-foreground sm:hidden"
                  aria-label={t("Back to conversations")}
                >
                  {t("Back")}
                </button>
                <span className="truncate">
                  {active.detailsUnavailable ? t("Details unavailable") : `@${active.contact.username ?? "unknown"}`}
                </span>
              </div>

              <div ref={scrollRef} className="min-h-0 flex-1 space-y-2 overflow-y-auto p-4">
                {active.detailsUnavailable ? (
                  <p role="status" className="text-sm text-muted">
                    {t("Instagram could not load the details of this conversation. Other conversations are still available. You can check this chat in Instagram.")}
                  </p>
                ) : threadError && messages.length === 0 ? (
                  <p className="text-sm text-error">
                    {threadError === "Failed to load messages" ? t("Failed to load messages") : threadError}
                  </p>
                ) : (threadLoading || !threadInfo) && messages.length === 0 ? (
                  <p className="text-sm text-muted">{t("Loading…")}</p>
                ) : messages.length === 0 ? (
                  <p className="text-sm text-muted">{t("No messages.")}</p>
                ) : (
                  messages.map((m) => (
                    <div
                      key={m.id}
                      className={`flex ${m.fromMe ? "justify-end" : "justify-start"}`}
                    >
                      <div
                        className={`max-w-[75%] rounded-lg px-3 py-2 text-sm ${
                          m.fromMe
                            ? "bg-accent text-accent-foreground"
                            : "bg-surface text-foreground border border-border"
                        }`}
                      >
                        <p className="whitespace-pre-wrap break-words">{m.text}</p>
                        <p
                          className={`mt-1 text-[10px] ${
                            m.fromMe ? "text-accent-foreground/80" : "text-muted"
                          }`}
                        >
                          {formatTime(m.createdTime, locale)}
                        </p>
                      </div>
                    </div>
                  ))
                )}
              </div>

              <div className="shrink-0 border-t border-border p-3">
                {threadInfo?.messagingWindow.state === "closed" && (
                  <p className="mb-2 text-xs text-muted">
                    {t("Instagram's 24-hour reply window has closed. It may reject a message until this person writes again.")}
                  </p>
                )}
                {sendError && (
                  <p className="mb-2 text-xs text-error">{sendError}</p>
                )}
                <div className="flex items-end gap-2">
                  <textarea
                    disabled={active.detailsUnavailable || !active.contact.id}
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={handleKeyDown}
                    rows={1}
                    placeholder={t("Write a reply…  (Enter to send, Shift+Enter for a new line)")}
                    className="max-h-32 min-h-[40px] flex-1 resize-none rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-muted focus:border-accent/40 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => void handleSend()}
                    disabled={sending || !draft.trim() || !active.contact.id || active.detailsUnavailable}
                    className="rounded-lg bg-accent px-4 py-2 text-sm font-medium text-accent-foreground hover:bg-accent-hover disabled:opacity-50"
                  >
                    {sending ? t("Sending…") : t("Send")}
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
