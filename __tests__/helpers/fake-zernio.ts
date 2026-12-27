import { vi } from "vitest";

const MINUTE = 60_000;

export interface FakeComment {
  id: string;
  message: string;
  createdTime: string;
  from: { id: string; username?: string };
}

/**
 * Zernio's comment reads behind its real limit: 60 requests per key in each
 * clock minute, then 429 with Retry-After.
 */
export function fakeZernio() {
  const used = new Map<string, number>();
  const state = {
    /** Every read that was let through. */
    reads: [] as { key: string; postId: string; at: number }[],
    /** Replies and DMs. */
    sends: [] as string[],
    refused: 0,
    comments: new Map<string, FakeComment[]>(),
    /** Posts that answer with this status instead. */
    failing: new Map<string, number>(),
    /** Requests other parts of the app make at the start of each minute. */
    otherUse: 0,
    pageSize: 42,
    /** Keys of one Zernio workspace share its limit. By default each has its own. */
    poolOf: (key: string) => key,
    /** The most any limit was used in a minute, `otherUse` included. */
    mostUsed: 0,
    reset() {
      used.clear();
      state.reads = [];
      state.sends = [];
      state.refused = 0;
      state.comments.clear();
      state.failing.clear();
      state.otherUse = 0;
      state.pageSize = 42;
      state.poolOf = (key) => key;
      state.mostUsed = 0;
    },
  };
  const fetchMock = vi.fn(async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const key = new Headers(init.headers).get("authorization")!;
    const pool = state.poolOf(key);
    const now = Date.now();
    const minute = Math.floor(now / MINUTE);
    const reset = (minute + 1) * MINUTE;
    const count = (used.get(`${pool}:${minute}`) ?? state.otherUse) + 1;
    used.set(`${pool}:${minute}`, count);
    state.mostUsed = Math.max(state.mostUsed, count);
    const headers = {
      "x-ratelimit-limit": "60",
      "x-ratelimit-remaining": String(Math.max(0, 60 - count)),
      "x-ratelimit-reset": String(reset / 1000),
    };
    if (count > 60) {
      state.refused += 1;
      return Response.json(
        {},
        { status: 429, headers: { ...headers, "retry-after": String(Math.ceil((reset - now) / 1000)) } }
      );
    }
    const path = url.pathname.replace("/api/v1", "");
    if (init.method === "POST") {
      state.sends.push(path);
      return Response.json({ messageId: "m", data: { commentId: "r" } }, { headers });
    }
    if (path.endsWith("/posts")) {
      return Response.json({ posts: [] }, { headers });
    }
    const postId = decodeURIComponent(path.split("/")[3]);
    state.reads.push({ key, postId, at: now });
    const status = state.failing.get(postId);
    if (status) return Response.json({}, { status, headers });
    const from = Number(url.searchParams.get("cursor") ?? 0);
    const all = state.comments.get(postId) ?? [];
    const end = from + state.pageSize;
    return Response.json(
      {
        comments: all.slice(from, end),
        pagination: { hasMore: end < all.length, cursor: String(end) },
      },
      { headers }
    );
  });
  return { ...{ fetchMock }, state };
}
