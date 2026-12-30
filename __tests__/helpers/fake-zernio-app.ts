/** Zernio's accounts, webhooks and post schedule, in memory. */
export interface ZernioPost {
  _id: string;
  status: "scheduled" | "draft" | "published" | "publishing";
  externalId: string;
  scheduledFor?: string;
  content: string;
  platforms: { platform: string; accountId: string; status: string; platformPostId?: string; platformPostUrl?: string }[];
}
type Call = { method: string; path: string; query: Record<string, string>; body: Record<string, unknown> };

export function fakeZernioApp() {
  const state = {
    calls: [] as Call[],
    accounts: [] as { _id: string; platform: string; profileId: string; platformUserId: string; username: string; canPost?: boolean }[],
    posts: new Map<string, ZernioPost>(),
    webhooks: [] as { _id: string; url: string }[],
    comments: new Map<string, unknown[]>(),
    sends: [] as { path: string; body: Record<string, unknown> }[],
    fail: (() => undefined) as (call: Call) => number | undefined,
    /** Do the work, but lose the answer. */
    lose: (() => false) as (call: Call) => boolean,
    /** Answers wait for this. */
    hold: null as Promise<unknown> | null,
    reset() {
      state.calls = [];
      state.accounts = [];
      state.posts.clear();
      state.webhooks = [];
      state.comments.clear();
      state.sends = [];
      state.fail = () => undefined;
      state.lose = () => false;
      state.hold = null;
    },
    scheduled: () => [...state.posts.values()].filter((p) => p.status === "scheduled"),
    /** The clock reached this time. */
    publishDue(now: number) {
      for (const post of state.scheduled())
        if (Date.parse(post.scheduledFor ?? "") <= now) {
          post.status = "published";
          Object.assign(post.platforms[0], {
            status: "published",
            platformPostId: `native-${post._id}`,
            platformPostUrl: `https://www.instagram.com/p/${post._id}/`,
          });
        }
    },
  };

  function handle(call: Call): Response {
    const { method, path, query, body } = call;
    if (path === "/profiles") return Response.json({ profiles: [{ _id: "profile", name: "Main" }] });
    if (path === "/accounts/health")
      return Response.json({
        accounts: state.accounts.map((a) => ({ accountId: a._id, platform: a.platform, canPost: a.canPost !== false })),
      });
    if (path === "/accounts")
      return Response.json({ accounts: state.accounts.filter((a) => a.platform === query.platform && a.profileId === query.profileId) });
    if (path === "/webhooks/settings") {
      if (method === "GET") return Response.json({ webhooks: state.webhooks });
      if (method === "POST") state.webhooks.push({ _id: `hook-${state.webhooks.length + 1}`, url: String(body.url) });
      return Response.json({ webhook: state.webhooks.at(-1) });
    }
    if (path === "/posts" && method === "POST") {
      const id = `zpost-${state.posts.size + 1}`;
      state.posts.set(id, {
        _id: id,
        status: body.scheduledFor ? "scheduled" : "publishing",
        externalId: String(body.externalId),
        scheduledFor: body.scheduledFor as string | undefined,
        content: String(body.content),
        platforms: (body.platforms as { platform: string; accountId: string }[]).map((p) => ({ ...p, status: "pending" })),
      });
      return Response.json({ post: state.posts.get(id) });
    }
    if (path.startsWith("/posts/")) {
      const post = state.posts.get(decodeURIComponent(path.slice("/posts/".length)));
      if (!post) return Response.json({}, { status: 404 });
      if (method === "PUT" && body.isDraft) post.status = "draft";
      return Response.json({ post });
    }
    if (path.startsWith("/inbox/comments/")) {
      const [, , , postId, ...action] = path.split("/");
      if (method === "POST" || action.length) {
        state.sends.push({ path, body });
        return Response.json({ messageId: "m", data: { commentId: "r" } });
      }
      if (!state.comments.has(postId)) return Response.json({}, { status: 404 });
      return Response.json({ comments: state.comments.get(postId), pagination: { hasMore: false } });
    }
    if (path.startsWith("/inbox/")) {
      if (method === "GET") return Response.json({ data: [], messages: [], conversations: [] });
      state.sends.push({ path, body });
      return Response.json({ messageId: "m", data: { messageId: "m" } });
    }
    return Response.json({}, { status: 404 });
  }

  async function fetch(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const call: Call = {
      method: init.method ?? "GET",
      path: url.pathname.replace("/api/v1", ""),
      query: Object.fromEntries(url.searchParams),
      body: typeof init.body === "string" ? JSON.parse(init.body) : {},
    };
    state.calls.push(call);
    if (state.hold && call.method === "PUT") await state.hold;
    const status = state.fail(call);
    if (status) return Response.json({}, { status });
    const lost = state.lose(call);
    const response = handle(call);
    return lost ? Response.json({}, { status: 504 }) : response;
  }
  return { state, fetch };
}
