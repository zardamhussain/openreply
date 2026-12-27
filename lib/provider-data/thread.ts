import type { ThreadMessage } from "@/app/api/instagram/conversations/[id]/route";
import type { Freshness } from "./freshness";

/** `local` marks a message we know of before the provider's list shows it. */
export type SavedMessage = ThreadMessage & { local?: number };

export interface ThreadSnapshot {
  messages: SavedMessage[];
  /** Provider time of the newest message known to come from the contact. */
  lastIncomingAt: string | null;
}

export interface MessagingWindow {
  state: "open" | "closed" | "unknown";
  closesAt: string | null;
}

const LOCAL_KEEP_MS = 5 * 60_000;
const SAME_MESSAGE_MS = 2 * 60_000;
const MAX_MESSAGES = 50;
const MESSAGING_WINDOW_MS = 24 * 60 * 60_000;

/** Meta writes "+0000", which not every engine parses. */
export function parseTime(value: string | null | undefined) {
  return value
    ? Date.parse(value.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"))
    : Number.NaN;
}

export function latestTime(a: string | null, b: string | null) {
  const [x, y] = [parseTime(a), parseTime(b)];
  if (Number.isNaN(x)) return Number.isNaN(y) ? null : b;
  return y > x ? b : a;
}

function sortMessages(messages: SavedMessage[]) {
  return messages
    .sort((a, b) => parseTime(a.createdTime) - parseTime(b.createdTime) || 0)
    .slice(-MAX_MESSAGES);
}

export function addMessage(
  thread: ThreadSnapshot,
  message: SavedMessage
): ThreadSnapshot {
  if (thread.messages.some((m) => m.id === message.id)) return thread;
  return { ...thread, messages: sortMessages([...thread.messages, message]) };
}

/**
 * A provider's list can lag behind a message just sent or received. Keep those
 * for a few minutes until the list has them. Ids may differ between the send
 * response and the list, so the same text at the same time also counts, each
 * listed message standing for one local one.
 */
export function mergeThread(
  fetched: ThreadSnapshot,
  previous: ThreadSnapshot | null,
  now = Date.now()
): ThreadSnapshot {
  const ids = new Set(fetched.messages.map((m) => m.id));
  const previousIds = new Set(
    previous?.messages.filter((m) => !m.local).map((m) => m.id)
  );
  const candidates = fetched.messages.filter((m) => !previousIds.has(m.id));
  const pending = (previous?.messages ?? []).filter((local) => {
    if (!local.local || now - local.local > LOCAL_KEEP_MS) return false;
    if (ids.has(local.id)) return false;
    const match = candidates.findIndex(
      (m) =>
        m.fromMe === local.fromMe &&
        m.text.trim() === local.text.trim() &&
        Math.abs(parseTime(m.createdTime) - parseTime(local.createdTime)) <
          SAME_MESSAGE_MS
    );
    if (match === -1) return true;
    candidates.splice(match, 1);
    return false;
  });
  return {
    messages: sortMessages([...fetched.messages, ...pending]),
    lastIncomingAt: latestTime(
      fetched.lastIncomingAt,
      previous?.lastIncomingAt ?? null
    ),
  };
}

/**
 * Whether Instagram's 24-hour reply window is open. A received message is a
 * fact however old the copy is, so "open" only ever rests on a real message
 * less than a day old, measured now. "closed" needs an up-to-date copy, since
 * the contact may have written since. This informs the user; every send is
 * still decided by Instagram.
 */
export function messagingWindow(
  thread: ThreadSnapshot,
  freshness: Freshness,
  now = Date.now()
): MessagingWindow {
  const last = parseTime(thread.lastIncomingAt);
  if (Number.isNaN(last) || freshness.error)
    return { state: "unknown", closesAt: null };
  const closesAt = last + MESSAGING_WINDOW_MS;
  if (now < closesAt)
    return { state: "open", closesAt: new Date(closesAt).toISOString() };
  return {
    state: freshness.refreshing ? "unknown" : "closed",
    closesAt: new Date(closesAt).toISOString(),
  };
}
