import { describe, expect, it } from "vitest";
import {
  describeFreshness,
  isDue,
  isStale,
  mayForce,
  type Freshness,
  type SnapshotState,
} from "../lib/provider-data/freshness";
import { coversSince, postsWithin, sumPosts } from "../lib/provider-data/overview";
import {
  mergeThread,
  messagingWindow,
  type SavedMessage,
  type ThreadSnapshot,
} from "../lib/provider-data/thread";
import {
  noteZernioResponse,
  readZernioWindow,
} from "../lib/zernio/rate-window";

const NOW = Date.parse("2026-12-27T12:00:00Z");
const HOUR = 60 * 60_000;
const at = (ms: number) => new Date(NOW + ms);
const connected = at(-30 * 24 * HOUR);
const row = (state: Partial<SnapshotState> = {}): SnapshotState => ({
  fetchedAt: at(-10_000),
  attemptedAt: at(-10_000),
  invalidatedAt: null,
  nextAttemptAt: null,
  errorCode: null,
  errorMessage: null,
  ...state,
});
const failed = { errorCode: "PROVIDER", errorMessage: "x", nextAttemptAt: at(30_000) };

describe("staleness", () => {
  it("asks for nothing while the data is fresh", () => {
    expect(isDue(row(), "conversations", connected, NOW)).toBe(false);
    expect(describeFreshness(row(), "conversations", connected, NOW)).toEqual({
      updatedAt: at(-10_000).toISOString(),
      refreshing: false,
      error: null,
    });
  });

  it("ages each kind of data at its own pace", () => {
    const old = row({ fetchedAt: at(-5 * 60_000) });
    expect(isStale(old, "conversations", NOW)).toBe(true);
    expect(isStale(old, "thread", NOW)).toBe(true);
    expect(isStale(old, "overview", NOW)).toBe(false);
    expect(isStale(row({ fetchedAt: at(-16 * 60_000) }), "overview", NOW)).toBe(true);
  });

  it("is stale as soon as something newer is known, even mid-refresh", () => {
    // fetchedAt is when the refresh started, so a message during it counts.
    expect(isStale(row({ invalidatedAt: at(-9_000) }), "thread", NOW)).toBe(true);
    expect(isStale(row({ invalidatedAt: at(-11_000) }), "thread", NOW)).toBe(false);
  });

  it("backs off after a failure and still says what went wrong", () => {
    const state = row({ fetchedAt: at(-HOUR), ...failed });
    expect(isDue(state, "conversations", connected, NOW)).toBe(false);
    expect(describeFreshness(state, "conversations", connected, NOW)).toMatchObject({
      refreshing: false,
      error: { code: "PROVIDER", message: "x" },
    });
    expect(isDue(state, "conversations", connected, NOW + 31_000)).toBe(true);
  });

  it("forgets an expired session once the account is reconnected", () => {
    const state = row({ fetchedAt: at(-HOUR), ...failed, errorCode: "EXPIRED" });
    const reconnected = at(-1_000);
    expect(isDue(state, "overview", reconnected, NOW)).toBe(true);
    expect(describeFreshness(state, "overview", reconnected, NOW).error).toBeNull();
  });

  it("lets a user skip the backoff, but not a rate limit or their own last click", () => {
    const old = { attemptedAt: at(-HOUR), fetchedAt: at(-HOUR) };
    expect(mayForce(row(old), NOW)).toBe(true);
    expect(mayForce(row({ ...old, ...failed }), NOW)).toBe(true);
    expect(mayForce(row({ ...old, ...failed, errorCode: "RATE_LIMITED" }), NOW)).toBe(false);
    expect(mayForce(row({ ...old, nextAttemptAt: at(30_000) }), NOW)).toBe(false);
    expect(mayForce(row({ attemptedAt: at(-2_000) }), NOW)).toBe(false);
  });
});

describe("messaging window", () => {
  const fresh: Freshness = { updatedAt: at(0).toISOString(), refreshing: false, error: null };
  const thread = (ms: number | null): ThreadSnapshot => ({
    messages: [],
    lastIncomingAt: ms === null ? null : at(ms).toISOString(),
  });
  const state = (t: ThreadSnapshot, f = fresh, now = NOW) => messagingWindow(t, f, now).state;

  it("closes with the clock, not with the next refresh", () => {
    expect(state(thread(-23 * HOUR))).toBe("open");
    expect(state(thread(-23 * HOUR), fresh, NOW + 2 * HOUR)).toBe("closed");
  });

  it("never claims open without a real recent message or with a failing account", () => {
    expect(state(thread(null))).toBe("unknown");
    expect(state(thread(-HOUR), { ...fresh, error: { code: "EXPIRED", message: "" } })).toBe("unknown");
  });

  it("does not claim closed from an old copy", () => {
    expect(state(thread(-25 * HOUR), { ...fresh, refreshing: true })).toBe("unknown");
  });
});

describe("merging a refreshed thread", () => {
  const message = (id: string, text: string, ms: number, extra = {}): SavedMessage => ({
    id, text, fromMe: true, fromUsername: null, createdTime: at(ms).toISOString(), ...extra,
  });
  const thread = (...messages: SavedMessage[]): ThreadSnapshot => ({ messages, lastIncomingAt: null });
  const ids = (t: ThreadSnapshot) => t.messages.map((m) => m.id);

  it("keeps a sent message the provider does not list yet, then drops the duplicate", () => {
    const local = message("send-1", "ok", -5_000, { local: NOW - 5_000 });
    const lagging = mergeThread(thread(message("a", "hi", -HOUR)), thread(message("a", "hi", -HOUR), local), NOW);
    expect(ids(lagging)).toEqual(["a", "send-1"]);
    const caughtUp = mergeThread(thread(message("a", "hi", -HOUR), message("other-id", "ok", -4_000)), lagging, NOW);
    expect(ids(caughtUp)).toEqual(["a", "other-id"]);
  });

  it("does not collapse the same text sent twice", () => {
    const [one, two] = ["one", "two"].map((id) => message(id, "ok", -5_000, { local: NOW - 5_000 }));
    expect(ids(mergeThread(thread(message("listed", "ok", -5_000)), thread(one, two), NOW)))
      .toEqual(["listed", "two"]);
  });

  it("gives up on a message the provider never lists", () => {
    const local = message("gone", "ok", -HOUR, { local: NOW - HOUR });
    expect(ids(mergeThread(thread(), thread(local), NOW))).toEqual([]);
  });
});

describe("what Zernio says is left", () => {
  const note = (path: string, remaining: string, status = 200, apiKey = "key") =>
    noteZernioResponse({
      apiKey, path, status, now: NOW,
      headers: new Headers({
        "x-ratelimit-remaining": remaining,
        "x-ratelimit-reset": String((NOW + 40_000) / 1000),
      }),
    });

  it("tracks each key and the separate analytics counter until the reset", () => {
    note("/accounts/1/posts", "12");
    note("/analytics?postId=1", "55");
    expect(readZernioWindow("key", "main", NOW)?.remaining).toBe(12);
    expect(readZernioWindow("key", "analytics", NOW)?.remaining).toBe(55);
    expect(readZernioWindow("another-key", "main", NOW)).toBeNull();
    expect(readZernioWindow("key", "main", NOW + 41_000)).toBeNull();
  });

  it("counts follower history with the main calls", () => {
    note("/accounts/1/posts", "40", 200, "history");
    note("/analytics/instagram/follower-history?accountId=1", "39", 200, "history");
    expect(readZernioWindow("history", "main", NOW)?.remaining).toBe(39);
    expect(readZernioWindow("history", "analytics", NOW)).toBeNull();
  });

  it("does not let an hourly limit stop the whole key for longer than a minute", () => {
    noteZernioResponse({
      apiKey: "hourly", path: "/inbox/comments/1", status: 429, retryAfterMs: 30 * 60_000, now: NOW,
    });
    expect(readZernioWindow("hourly", "main", NOW + 59_000)?.remaining).toBe(0);
    expect(readZernioWindow("hourly", "main", NOW + 60_000)).toBeNull();
  });

  it("treats a 429 as nothing left", () => {
    note("/inbox/comments/1", "9", 429, "limited");
    expect(readZernioWindow("limited", "main", NOW + 59_000)?.remaining).toBe(0);
  });
});

describe("posts in a date range", () => {
  const post = (timestamp: string, views: number | null = 1) => ({
    id: timestamp, caption: null, permalink: null, thumbnailUrl: null, mediaType: "IMAGE", timestamp,
    views, reach: 2, likes: 3, comments: 4, saved: null, shares: 0,
  });
  const start = new Date("2026-12-26T18:30:00Z");
  const end = new Date("2027-01-02T18:30:00Z");

  it("includes the first instant and leaves out the last, also with Instagram's offset format", () => {
    const posts = ["2027-01-02T18:30:00+0000", "2027-01-02T18:29:59+0000", "2026-12-26T18:30:00+0000", "2026-12-26T18:29:59+0000"].map((t) => post(t));
    expect(postsWithin(posts, start, end)).toEqual(posts.slice(1, 3));
    expect(postsWithin(posts, null, end)).toEqual(posts.slice(1));
  });

  it("knows when the saved posts may not reach back far enough", () => {
    const older = post("2026-12-01T00:00:00Z");
    const newer = post("2027-01-01T00:00:00Z");
    expect(coversSince([newer, older], 2, start)).toBe(true);
    expect(coversSince([newer, newer], 2, start)).toBe(false);
    // An old pinned post at the top proves nothing.
    expect(coversSince([older, newer], 2, start)).toBe(false);
    // Fewer than asked for is the whole account.
    expect(coversSince([newer], 2, start)).toBe(true);
    expect(coversSince([], 2, null)).toBe(true);
    expect(coversSince([newer, older], 2, null)).toBe(false);
  });

  it("does not turn a missing number into zero", () => {
    expect(sumPosts([post("x", null), post("y", 5)])).toMatchObject({ posts: 2, views: 5, saved: null, shares: 0, likes: 6 });
    expect(sumPosts([])).toMatchObject({ posts: 0, views: 0, likes: 0 });
  });
});
