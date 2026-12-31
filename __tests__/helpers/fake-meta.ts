/**
 * Meta's Graph API as Unified Login uses it, in memory. Requests go to
 * graph.facebook.com with a business token. An account the token does not
 * cover answers like the real API does for something it will not show.
 */
export interface FakeInstagram {
  id: string;
  username: string;
  name?: string;
  followers?: number;
  /** "Allow access to messages" in the Instagram app. */
  messagesOff?: boolean;
}

export interface FakeToken {
  appId?: string;
  businessId?: string;
  permissions: string[];
  /** Seconds since 1970. 0 never expires. */
  expiresAt?: number;
  expired?: boolean;
  accounts: string[];
}

export interface FakeCall {
  method: string;
  host: string;
  path: string;
  query: Record<string, string>;
  token: string | null;
  body: Record<string, unknown>;
}

type Failure = { status?: number; code: number; subcode?: number; message?: string };

export const ALL_UNIFIED_PERMISSIONS = [
  "instagram_basic",
  "instagram_manage_comments",
  "instagram_manage_messages",
  "instagram_content_publish",
  "instagram_manage_insights",
];

export function fakeMeta({ appId = "111", appSecret = "meta-secret" } = {}) {
  const state = {
    calls: [] as FakeCall[],
    accounts: new Map<string, FakeInstagram>(),
    /** Login code to the token it is exchanged for. */
    codes: new Map<string, string>(),
    tokens: new Map<string, FakeToken>(),
    /** Fields each account sends to the app. */
    subscriptions: new Map<string, string[]>(),
    /** Media id to its owner, and an account it was published together with. */
    media: new Map<string, { owner: string; caption?: string; comments?: unknown[]; code?: string; at?: number; with?: string }>(),
    /** What the inbox lists: person to their ID here. Empty means one fan. */
    people: {} as Record<string, string>,
    followers: new Map<string, boolean>(),
    messages: [] as { from: string; recipient: unknown; message: unknown }[],
    replies: [] as { commentId: string; message: unknown }[],
    containers: new Map<string, { owner: string; params: Record<string, string> }>(),
    published: [] as { id: string; owner: string; containerId: string }[],
    /** Return a failure to make the matching request fail. */
    fail: (() => undefined) as (call: FakeCall) => Failure | undefined,
    of: (method: string, path: RegExp) =>
      state.calls.filter((c) => c.method === method && path.test(c.path)),
    reset() {
      state.calls = [];
      for (const map of [
        state.accounts, state.codes, state.tokens, state.subscriptions,
        state.media, state.followers, state.containers,
      ]) map.clear();
      state.messages = [];
      state.replies = [];
      state.published = [];
      state.people = {};
      state.fail = () => undefined;
    },
  };

  function error({ status = 400, code, subcode, message = "Fake refusal" }: Failure) {
    return Response.json(
      { error: { message, type: "OAuthException", code, error_subcode: subcode, fbtrace_id: "t" } },
      { status }
    );
  }
  const unknown = () =>
    error({ code: 100, subcode: 33, message: "Unsupported request - object does not exist or missing permissions" });

  const identity = (id: string, media: { owner: string; code?: string; at?: number }) => ({
    id, owner: { id: media.owner }, timestamp: new Date(media.at ?? Date.now()).toISOString(),
    permalink: `https://www.instagram.com/p/${media.code ?? id}/`,
  });

  function handle(input: string | URL | Request, init: RequestInit = {}): Response {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const raw = init.body;
    const body: Record<string, unknown> =
      raw instanceof URLSearchParams
        ? Object.fromEntries(raw)
        : typeof raw === "string" ? JSON.parse(raw) : {};
    const call: FakeCall = {
      method: init.method ?? "GET",
      host: url.hostname,
      path: url.pathname.replace(/^\/v[\d.]+/, ""),
      query: Object.fromEntries(url.searchParams),
      token:
        new Headers(init.headers).get("authorization")?.replace("Bearer ", "") ??
        url.searchParams.get("access_token"),
      body,
    };
    state.calls.push(call);
    if (url.hostname !== "graph.facebook.com")
      throw new Error(`Unexpected request to ${url.hostname}`);
    const failure = state.fail(call);
    if (failure) return error(failure);

    const { method, path, query } = call;
    if (path === "/oauth/access_token") {
      const token = state.codes.get(query.code);
      if (query.client_id !== appId || query.client_secret !== appSecret || !token)
        return error({ code: 100, subcode: 36009, message: "This authorization code has been used." });
      state.codes.delete(query.code);
      return Response.json({ access_token: token, token_type: "bearer" });
    }
    if (path === "/debug_token") {
      if (call.token !== `${appId}|${appSecret}`) return error({ status: 401, code: 190 });
      const token = state.tokens.get(query.input_token);
      return Response.json({
        data: {
          app_id: token?.appId ?? appId,
          is_valid: Boolean(token && !token.expired),
          expires_at: token?.expiresAt ?? 0,
          scopes: token?.permissions ?? [],
          type: "SYSTEM_USER",
        },
      });
    }

    const token = state.tokens.get(call.token ?? "");
    if (!token || token.expired)
      return error({ status: 401, code: 190, subcode: 463, message: "Error validating access token: Session has expired" });
    const needs = (permission: string) =>
      token.permissions.includes(permission)
        ? null
        : error({ status: 403, code: 200, message: `Requires ${permission} permission` });

    if (path === "/me") return Response.json({ client_business_id: token.businessId, id: "system-user" });
    if (path === "/me/assigned_instagram_accounts") {
      if (!token.permissions.includes("instagram_basic"))
        return error({ code: 100, message: "(#100) Requires instagram_basic permission to manage the object" });
      return Response.json({
        data: token.accounts.map((id) => {
          const account = state.accounts.get(id)!;
          return { id, username: account.username, name: account.name };
        }),
      });
    }

    const [, node, edge] = path.split("/").map(decodeURIComponent);
    if (node === token.businessId && edge === "system_user_access_tokens") {
      const next = `${call.token}-renewed`;
      state.tokens.set(next, { ...token });
      return Response.json({ access_token: next });
    }

    const account = state.accounts.get(node);
    if (account && token.accounts.includes(node)) {
      switch (edge) {
        case undefined:
          return Response.json({
            id: node, username: account.username, name: account.name,
            profile_picture_url: "https://cdn.example.com/avatar.jpg",
            followers_count: account.followers ?? 0,
          });
        case "subscribed_apps":
          if (method === "DELETE") state.subscriptions.delete(node);
          else state.subscriptions.set(node, String(body.subscribed_fields).split(","));
          return Response.json({ success: true });
        case "media":
          if (method === "POST") {
            const refused = needs("instagram_content_publish");
            if (refused) return refused;
            const id = `container-${state.containers.size + 1}`;
            state.containers.set(id, { owner: node, params: body as Record<string, string> });
            return Response.json({ id });
          }
          return Response.json({
            data: [...state.media].filter(([, m]) => m.owner === node || m.with === node)
              .map(([id, m]) => ({ ...identity(id, m), caption: m.caption, media_type: "IMAGE" })),
          });
        case "media_publish": {
          const id = `published-${state.published.length + 1}`;
          state.published.push({ id, owner: node, containerId: String(body.creation_id) });
          state.media.set(id, { owner: node });
          return Response.json({ id });
        }
        case "content_publishing_limit":
          return needs("instagram_content_publish") ?? Response.json({ data: [{ quota_usage: 0 }] });
        case "conversations":
          if (account.messagesOff)
            return error({ status: 403, code: 200, message: "The user has disabled access to Instagram direct messages" });
          if (Object.keys(state.people).length)
            return Response.json({
              data: Object.entries(state.people).map(([name, id]) => ({
                id: `m-${name}`, participants: { data: [{ id: node, username: account.username }, { id, username: name }] },
              })),
            });
          return Response.json({
            data: [{
              id: "conversation-1", updated_time: new Date().toISOString(),
              participants: { data: [{ id: node }, { id: "fan", username: "fan" }] },
              messages: { data: [{ id: "m1", message: "hello", from: { id: "fan", username: "fan" }, created_time: new Date().toISOString() }] },
            }],
          });
        case "messages":
          state.messages.push({ from: node, recipient: body.recipient, message: body.message });
          return Response.json({ recipient_id: "fan", message_id: `sent-${state.messages.length}` });
        case "insights":
          return Response.json({ data: [{ name: "follower_count", values: [{ value: 3, end_time: new Date().toISOString() }] }] });
      }
      return unknown();
    }

    const container = state.containers.get(node);
    if (container && token.accounts.includes(container.owner))
      return Response.json({ id: node, status_code: "FINISHED" });
    const media = state.media.get(node);
    if (media && token.accounts.includes(media.owner)) {
      if (edge === "comments") return Response.json({ data: media.comments ?? [] });
      if (edge === "insights")
        return needs("instagram_manage_insights") ??
          Response.json({ data: String(query.metric).split(",").map((name) => ({ name, values: [{ value: 7 }] })) });
      return Response.json(identity(node, media));
    }
    if (!edge && [...state.media.values()].some((m) =>
      token.accounts.includes(m.owner) && m.comments?.some((c) => (c as { id: string }).id === node)))
      return Response.json({ id: node });
    if (edge === "replies") {
      state.replies.push({ commentId: node, message: body.message });
      return Response.json({ id: `reply-${state.replies.length}` });
    }
    if (node === "conversation-1")
      return Response.json({ messages: { data: [{ id: "m1", message: "hello", from: { id: "fan" } }] } });
    if (state.followers.has(node))
      return Response.json({ id: node, username: "fan", is_user_follow_business: state.followers.get(node) });
    return unknown();
  }

  return { state, handle, fetch: async (input: string | URL | Request, init?: RequestInit) => handle(input, init) };
}
