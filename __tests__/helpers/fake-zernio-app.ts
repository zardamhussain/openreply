/** Zernio's accounts, webhooks and post schedule, in memory. */
export interface ZernioPost {
  _id: string;
  status: "scheduled" | "draft" | "published" | "publishing";
  externalId: string;
  scheduledFor?: string;
  content: string;
  createdAt: number;
  platforms: { platform: string; accountId: string; status: string; platformPostId?: string; platformPostUrl?: string }[];
}
type Call = { method: string; path: string; query: Record<string, string>; body: Record<string, unknown>; key?: string | null };

const DAY = 24 * 3_600_000;

export function fakeZernioApp() {
  /** Zernio never gives an ID twice, not even after a post was deleted. */
  let created = 0;
  const state = {
    calls: [] as Call[],
    accounts: [] as { _id: string; platform: string; profileId: string; platformUserId: string; username: string; canPost?: boolean; metadata?: Record<string, unknown> }[],
    posts: new Map<string, ZernioPost>(),
    /** Idempotency key to the post it created. Zernio's docs: it covers drafts too. */
    keys: new Map<string, string>(),
    webhooks: [] as { _id: string; url: string }[],
    /** By post. Zernio knows the posts that are here. */
    comments: new Map<string, unknown[]>(),
    /** Address code and time of a post, where they matter. */
    media: new Map<string, { code?: string; at?: number }>(),
    /** What the inbox lists: person to their ID here. */
    people: {} as Record<string, string>,
    sends: [] as { path: string; body: Record<string, unknown> }[],
    fail: (() => undefined) as (call: Call) => number | undefined,
    /** Do the work, but lose the answer. */
    lose: (() => false) as (call: Call) => boolean,
    /**
     * The process that sent this request stops. It never hears back; "before"
     * means Zernio did not get the request either.
     */
    stop: (() => undefined) as (call: Call) => "before" | "after" | undefined,
    /** Answer 504, and do the work only this many milliseconds later. */
    delay: (() => 0) as (call: Call) => number,
    delayed: [] as { at: number; call: Call }[],
    /** A request met `stop`. */
    stopped: false,
    /** Answers wait for this. */
    hold: null as Promise<unknown> | null,
    reset() {
      state.calls = [];
      state.accounts = [];
      state.posts.clear();
      state.keys.clear();
      state.webhooks = [];
      state.comments.clear();
      state.media.clear();
      state.people = {};
      state.sends = [];
      state.fail = () => undefined;
      state.lose = () => false;
      state.delay = () => 0;
      state.delayed = [];
      state.stop = () => undefined;
      state.stopped = false;
      state.hold = null;
    },
    scheduled: () => [...state.posts.values()].filter((p) => p.status === "scheduled"),
    /** The clock reached this time. */
    publishDue(now: number) {
      const ready = state.delayed.filter((d) => d.at <= now);
      state.delayed = state.delayed.filter((d) => d.at > now);
      for (const { call } of ready) handle(call);
      for (const post of state.posts.values())
        if (post.status === "publishing" || (post.status === "scheduled" && Date.parse(post.scheduledFor ?? "") <= now)) {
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
    if (/^\/accounts\/[^/]+\/posts$/.test(path))
      return Response.json({
        posts: [...state.comments.keys()].map((id) => ({
          id, message: "", mediaType: "image",
          permalink: `https://www.instagram.com/p/${state.media.get(id)?.code ?? id}/`,
          createdTime: new Date(state.media.get(id)?.at ?? Date.now()).toISOString(),
        })),
        pagination: { nextCursor: null },
      });
    if (path === "/webhooks/settings") {
      if (method === "GET") return Response.json({ webhooks: state.webhooks });
      if (method === "POST") state.webhooks.push({ _id: `hook-${state.webhooks.length + 1}`, url: String(body.url) });
      return Response.json({ webhook: state.webhooks.at(-1) });
    }
    if (path === "/posts" && method === "GET")
      return Response.json({ posts: [...state.posts.values()].filter((p) => p.externalId === query.externalId) });
    if (path === "/posts" && method === "POST") {
      const known = call.key && state.keys.get(call.key);
      if (known) return Response.json({ post: state.posts.get(known) });
      const accountId = (body.platforms as { accountId: string }[])[0].accountId;
      const twin = [...state.posts.values()].find(
        (p) => p.status !== "draft" && p.createdAt + DAY > Date.now() && p.content === String(body.content) && p.platforms[0].accountId === accountId
      );
      if (twin) return Response.json({ code: "duplicate_content", existingPostId: twin._id }, { status: 409 });
      const id = `zpost-${++created}`;
      if (call.key) state.keys.set(call.key, id);
      state.posts.set(id, {
        _id: id,
        status: body.scheduledFor ? "scheduled" : "publishing",
        externalId: String(body.externalId),
        scheduledFor: body.scheduledFor as string | undefined,
        content: String(body.content),
        createdAt: Date.now(),
        platforms: (body.platforms as { platform: string; accountId: string }[]).map((p) => ({ ...p, status: "pending" })),
      });
      return Response.json({ post: state.posts.get(id) });
    }
    if (path.startsWith("/posts/")) {
      const post = state.posts.get(decodeURIComponent(path.slice("/posts/".length)));
      if (!post) return Response.json({}, { status: 404 });
      if (method === "PUT" && ["publishing", "published"].includes(post.status))
        return Response.json({ code: "invalid_resource_state" }, { status: 409 });
      if (method === "PUT" && body.isDraft) post.status = "draft";
      if (method === "PUT" && body.isDraft === false && post.status === "draft") {
        post.status = "scheduled";
        post.scheduledFor = String(body.scheduledFor);
      }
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
      if (method === "GET" && path === "/inbox/conversations" && Object.keys(state.people).length)
        return Response.json({ data: Object.entries(state.people).map(([name, id]) => ({
          id: `z-${name}`, participantId: id, participantUsername: name, updatedTime: "", lastMessage: "",
        })) });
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
      key: new Headers(init.headers).get("idempotency-key"),
    };
    state.calls.push(call);
    const stop = state.stop(call);
    if (stop) {
      if (stop === "after") handle(call);
      state.stopped = true;
      return new Promise<Response>(() => {});
    }
    if (state.hold && call.method === "PUT") await state.hold;
    const status = state.fail(call);
    if (status) return Response.json({}, { status });
    const delay = state.delay(call);
    if (delay) {
      state.delayed.push({ at: Date.now() + delay, call });
      return Response.json({}, { status: 504 });
    }
    const lost = state.lose(call);
    const response = handle(call);
    return lost ? Response.json({}, { status: 504 }) : response;
  }
  return { state, fetch };
}
