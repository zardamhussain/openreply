import { createHmac } from "node:crypto";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/app/generated/prisma/client";
import { fakeRedis } from "./helpers/fake-redis";
import { ALL_UNIFIED_PERMISSIONS, fakeMeta } from "./helpers/fake-meta";
import { openTestDatabase } from "./helpers/test-database";

const h = vi.hoisted(() => ({
  db: undefined as unknown as PrismaClient,
  userId: "owner",
  role: "OWNER",
  jobs: new Map<string, { name: string; data: Record<string, unknown> }>(),
}));
vi.mock("@/lib/db/client", () => ({
  get prisma() {
    return h.db;
  },
}));
vi.mock("@/lib/auth", () => ({
  auth: async () => (h.userId ? { user: { id: h.userId } } : null),
}));
vi.mock("@/lib/workspace-access", () => ({
  canManageWorkspace: (role: string) => role === "OWNER" || role === "ADMIN",
  getCurrentWorkspaceContext: async () => ({ workspaceId: "ws", userId: h.userId, role: h.role }),
}));
vi.mock("@/lib/queue/client", () => ({
  MESSAGE_JOB_NAME: "process-message",
  POSTBACK_JOB_NAME: "process-postback",
  getRedisConnection: () => redis,
  // BullMQ drops a job whose id it already has.
  getDMQueue: () => ({
    add: async (name: string, data: Record<string, unknown>, { jobId }: { jobId: string }) => {
      if (!h.jobs.has(jobId)) h.jobs.set(jobId, { name, data });
    },
  }),
}));

import { GET as connect } from "@/app/api/instagram/connect/route";
import { GET as callback } from "@/app/api/instagram/unified/callback/route";
import { GET as refreshTokens } from "@/app/api/cron/refresh-tokens/route";
import { GET as verifyWebhook, POST as webhook } from "@/app/api/webhook/route";
import { createOAuthState, decryptToken, encryptToken } from "@/lib/meta/oauth";

const url = process.env.TEST_DATABASE_URL;
const meta = fakeMeta();
const redis = fakeRedis();
const BASE = "https://app.example.com";

describe.skipIf(!url)("Unified Login", () => {
  let close: () => Promise<void>;

  beforeAll(async () => {
    const test = await openTestDatabase(url!, "unified");
    h.db = test.db;
    close = test.close;
    await h.db.user.createMany({ data: [{ id: "owner" }, { id: "other" }] });
    for (const id of ["ws", "ws2"])
      await h.db.workspace.create({ data: { id, name: id, ownerId: "owner" } });
    await h.db.workspaceMember.create({ data: { workspaceId: "ws", userId: "owner", role: "OWNER" } });
  }, 60_000);
  afterAll(() => close?.());

  beforeEach(async () => {
    for (const [name, value] of Object.entries({
      NEXTAUTH_URL: BASE,
      NEXTAUTH_SECRET: "state-secret",
      CRON_SECRET: "cron",
      ENCRYPTION_KEY: "a".repeat(64),
      META_APP_ID: "111",
      META_LOGIN_CONFIG_ID: "222",
      FACEBOOK_APP_SECRET: "meta-secret",
      INSTAGRAM_APP_ID: "",
      INSTAGRAM_APP_SECRET: "",
      WEBHOOK_VERIFY_TOKEN: "verify-me",
      META_UNIFIED_GRAPH_API_VERSION: "",
    }))
      vi.stubEnv(name, value);
    vi.stubGlobal("fetch", vi.fn(meta.fetch));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    h.userId = "owner";
    h.role = "OWNER";
    h.jobs.clear();
    meta.state.reset();
    meta.state.accounts.set("ig1", { id: "ig1", username: "shop", name: "Shop" });
    grant();
    await h.db.webhookEvent.deleteMany();
    await h.db.operationalEvent.deleteMany();
    await h.db.socialAccount.deleteMany();
  });

  function grant(token: Partial<Parameters<typeof meta.state.tokens.set>[1]> = {}) {
    meta.state.codes.set("code", "business-token");
    meta.state.tokens.set("business-token", {
      businessId: "biz",
      permissions: ALL_UNIFIED_PERMISSIONS,
      accounts: ["ig1"],
      ...token,
    });
  }

  async function finish(params: Record<string, string> = { code: "code" }) {
    const start = await connect(new Request(`${BASE}/api/instagram/connect?publishing=1`));
    const login = new URL(start.headers.get("location")!);
    const query = new URLSearchParams({ state: login.searchParams.get("state")!, ...params });
    const response = await callback(new NextRequest(`${BASE}/api/instagram/unified/callback?${query}`));
    return new URL(response.headers.get("location")!);
  }
  const account = () => h.db.socialAccount.findFirst({ where: { platformUserId: "ig1" } });

  it("sends the owner to Meta's login with the configuration", async () => {
    const response = await connect(new Request(`${BASE}/api/instagram/connect?publishing=1`));
    const login = new URL(response.headers.get("location")!);
    expect(login.origin + login.pathname).toBe("https://www.facebook.com/dialog/oauth");
    // The parameters of the Login URL that Meta's dashboard generates, and no scope.
    expect(Object.fromEntries(login.searchParams)).toEqual({
      state: expect.any(String),
      prompt: "login",
      display: "popup",
      override_default_response_type: "true",
      client_id: "111",
      config_id: "222",
      response_type: "code",
      redirect_uri: `${BASE}/api/instagram/unified/callback`,
    });
  });

  it("connects the shared account with publishing, webhooks and a token that does not expire", async () => {
    const to = await finish();
    expect(to.pathname + to.search).toBe("/dashboard?connected=true");
    const saved = (await account())!;
    expect(saved).toMatchObject({
      workspaceId: "ws", username: "shop", provider: "META", metaLogin: "UNIFIED",
      metaBusinessId: "biz", tokenExpiresAt: null, publishingGranted: true, webhookSubscribed: true,
    });
    expect(saved.accessToken).not.toContain("business-token");
    expect(decryptToken(saved.accessToken)).toBe("business-token");
    expect(meta.state.subscriptions.get("ig1")).toEqual([
      "comments", "messages", "messaging_postbacks", "messaging_seen",
    ]);
  });

  it("connects every account shared in one login", async () => {
    meta.state.accounts.set("ig2", { id: "ig2", username: "second" });
    grant({ accounts: ["ig1", "ig2"] });
    await finish();
    expect(await h.db.socialAccount.count({ where: { metaLogin: "UNIFIED" } })).toBe(2);
  });

  it.each([
    [{ error: "access_denied" }, "denied"],
    [{ error_message: "Invalid configuration" }, "failed"],
    [{}, "invalid"],
    [{ code: "used-twice" }, "failed"],
  ])("changes nothing when the login ends with %o", async (params, result) => {
    const to = await finish(params as Record<string, string>);
    expect(to.searchParams.get("instagram")).toBe(result);
    expect(await account()).toBeNull();
  });

  it("refuses a login started by someone else, a forged state and a member without rights", async () => {
    const call = async (state: string) => {
      const query = new URLSearchParams({ code: "code", state });
      const response = await callback(new NextRequest(`${BASE}/api/instagram/unified/callback?${query}`));
      return new URL(response.headers.get("location")!).searchParams.get("instagram");
    };
    expect(await call(createOAuthState("ws", { userId: "other" }))).toBe("invalid");
    expect(await call(createOAuthState("ws"))).toBe("invalid");
    expect(await call(createOAuthState("ws", { userId: "owner" }) + "x")).toBe("invalid");
    expect(await call(createOAuthState("ws2", { userId: "owner" }))).toBe("forbidden");
    expect(await account()).toBeNull();
    expect(meta.state.calls).toEqual([]);
  });

  it("names the missing permissions and connects nothing", async () => {
    grant({ permissions: ["instagram_basic", "instagram_manage_comments"] });
    const to = await finish();
    expect(to.searchParams.get("instagram")).toBe("missing_permissions");
    expect(to.searchParams.get("missing")).toBe("instagram_manage_messages");
    expect(await account()).toBeNull();
  });

  const checks = () => h.db.operationalEvent.findMany({ where: { message: "Instagram login checked" } });

  it("names the permissions when Meta grants none, instead of showing Meta's error", async () => {
    grant({ permissions: [], accounts: [] });
    const to = await finish();
    expect(Object.fromEntries(to.searchParams)).toEqual({
      instagram: "missing_permissions",
      missing: "instagram_basic,instagram_manage_comments,instagram_manage_messages",
    });
    // Asking anyway is what made Meta answer "Requires instagram_basic permission".
    expect(meta.state.of("GET", /assigned_instagram_accounts/)).toHaveLength(0);
    expect(await account()).toBeNull();
    expect(await checks()).toMatchObject([
      { level: "WARNING", payload: { tokenType: "SYSTEM_USER", permissions: [], missing: ALL_UNIFIED_PERMISSIONS, accountsGranted: null, expiresAt: "never" } },
    ]);
  });

  it("says that no account was shared when Meta has the permission but refuses the list", async () => {
    meta.state.fail = (c) =>
      c.path === "/me/assigned_instagram_accounts"
        ? { code: 100, message: "(#100) Requires instagram_basic permission to manage the object" }
        : undefined;
    expect((await finish()).searchParams.get("instagram")).toBe("no_accounts");
    expect(await checks()).toMatchObject([{ level: "WARNING", payload: { missing: [], accountsGranted: false } }]);
  });

  it("does not take another failure of the list for a missing account", async () => {
    meta.state.fail = (c) =>
      c.path === "/me/assigned_instagram_accounts" ? { code: 2, message: "Service temporarily unavailable" } : undefined;
    const to = await finish();
    expect(to.searchParams.get("instagram")).toBe("failed");
    expect(to.searchParams.get("reason")).toContain("Service temporarily unavailable");
    expect(await checks()).toMatchObject([{ payload: { accountsGranted: null } }]);
  });

  it("logs what was granted, and never the token, the code or the secret", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    grant({ expiresAt: 1_900_000_000 });
    await finish();
    const events = await h.db.operationalEvent.findMany();
    expect(await checks()).toMatchObject([
      { level: "INFO", payload: { missing: [], accountsGranted: true, expiresAt: "2030-03-17T17:46:40.000Z" } },
    ]);
    expect(Object.keys((await checks())[0].payload as object).sort()).toEqual(
      ["accountsGranted", "expiresAt", "missing", "permissions", "tokenType"]
    );
    const logged = JSON.stringify([events, info.mock.calls, vi.mocked(console.error).mock.calls]);
    for (const secret of ["business-token", "meta-secret", '"code"']) expect(logged).not.toContain(secret);
  });

  it("connects without publishing, and says so", async () => {
    grant({ permissions: ALL_UNIFIED_PERMISSIONS.filter((p) => p !== "instagram_content_publish") });
    const to = await finish();
    expect(to.searchParams.get("instagram")).toBe("limited");
    expect(to.searchParams.get("missing")).toBe("instagram_content_publish");
    expect((await account())?.publishingGranted).toBe(false);
  });

  it("explains a login that shared no account, and messages that are switched off", async () => {
    grant({ accounts: [] });
    expect((await finish()).searchParams.get("instagram")).toBe("no_accounts");
    grant();
    meta.state.accounts.get("ig1")!.messagesOff = true;
    const to = await finish();
    expect(to.searchParams.get("instagram")).toBe("messages_off");
    expect(to.searchParams.get("username")).toBe("shop");
  });

  it("refuses a token made for another app", async () => {
    grant({ appId: "999" });
    expect((await finish()).searchParams.get("instagram")).toBe("failed");
    expect(await account()).toBeNull();
  });

  it("leaves an account on Zernio or in another workspace as it is", async () => {
    for (const [result, data] of [
      ["on_zernio", { workspaceId: "ws", provider: "ZERNIO" as const, zernioAccountId: "z1" }],
      ["already_connected", { workspaceId: "ws2", provider: "ZERNIO" as const, zernioAccountId: "z1" }],
      ["already_connected", { workspaceId: "ws2", provider: "META" as const, zernioAccountId: null }],
    ] as const) {
      await h.db.socialAccount.deleteMany();
      const before = await h.db.socialAccount.create({
        data: { ...data, platform: "INSTAGRAM", platformUserId: "ig1", username: "old", accessToken: "old" },
      });
      grant();
      expect((await finish()).searchParams.get("instagram")).toBe(result);
      expect(await account()).toEqual(before);
      expect(meta.state.subscriptions.size).toBe(0);
    }
  });

  it("renews a business token that expires, and records a refusal", async () => {
    const soon = new Date(Date.now() + 86_400_000);
    await finish();
    await h.db.socialAccount.updateMany({ data: { tokenExpiresAt: soon } });
    const run = async () =>
      (await refreshTokens(new NextRequest(`${BASE}/api/cron/refresh-tokens`, {
        headers: { authorization: "Bearer cron" },
      }))).json();

    expect((await run()).data.results).toMatchObject([{ status: "refreshed" }]);
    const renewed = (await account())!;
    expect(decryptToken(renewed.accessToken)).toBe("business-token-renewed");
    expect(renewed.tokenExpiresAt!.getTime()).toBeGreaterThan(Date.now() + 59 * 86_400_000);
    const [call] = meta.state.of("POST", /system_user_access_tokens/);
    expect(call.body.appsecret_proof).toBe(
      createHmac("sha256", "meta-secret").update("business-token").digest("hex")
    );

    await h.db.socialAccount.updateMany({ data: { tokenExpiresAt: soon } });
    meta.state.tokens.get("business-token-renewed")!.expired = true;
    expect((await run()).data.results).toMatchObject([{ status: "failed" }]);
    expect(await h.db.operationalEvent.count({ where: { source: "TOKEN_REFRESH" } })).toBe(1);
    expect(decryptToken((await account())!.accessToken)).toBe("business-token-renewed");
  });

  it("does not try to renew a token that never expires", async () => {
    await finish();
    meta.state.calls = [];
    const response = await refreshTokens(new NextRequest(`${BASE}/api/cron/refresh-tokens`, {
      headers: { authorization: "Bearer cron" },
    }));
    expect((await response.json()).data.totalProcessed).toBe(0);
    expect(meta.state.calls).toEqual([]);
  });

  it("answers Meta's webhook check and accepts only events signed with the app secret", async () => {
    const check = (token: string) =>
      verifyWebhook(new NextRequest(
        `${BASE}/api/webhook?hub.mode=subscribe&hub.challenge=42&hub.verify_token=${token}`
      ));
    expect(await (await check("verify-me")).text()).toBe("42");
    expect((await check("wrong")).status).toBe(403);

    await finish();
    expect((await deliver(commentEvent("c1"), "someone-else")).status).toBe(401);
    expect(h.jobs.size).toBe(0);
  });

  function deliver(entry: Record<string, unknown>, secret = "meta-secret") {
    const body = JSON.stringify({ object: "instagram", entry: [{ id: "ig1", time: 1, ...entry }] });
    return webhook(new NextRequest(`${BASE}/api/webhook`, {
      method: "POST",
      headers: { "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}` },
      body,
    }));
  }
  /** Unified Login names the comment `comment_id`, the original login `id`. */
  const commentEvent = (id: string) => ({
    changes: [{ field: "comments", value: { comment_id: id, text: "guide", from: { id: "fan", username: "fan" }, media: { id: "post1" } } }],
  });

  it("queues a comment, a button tap and a message once, however often Meta repeats them", async () => {
    await finish();
    const events = [
      commentEvent("c1"),
      { messaging: [{ sender: { id: "fan" }, postback: { mid: "tap1", payload: "reveal:a1:open" } }] },
      { messaging: [{ sender: { id: "fan" }, message: { mid: "msg1", text: "guide" } }] },
    ];
    for (const event of [...events, ...events])
      expect((await deliver(event)).status).toBe(200);
    expect([...h.jobs.values()].map((job) => job.name).sort()).toEqual([
      "process-comment", "process-message", "process-postback",
    ]);
    expect(h.jobs.get("comment_ig1_c1")!.data).toMatchObject({ commentText: "guide", mediaId: "post1" });
  });

  it("starts the reading fallback from a read receipt that names a message", async () => {
    await finish();
    const saved = (await account())!;
    const automation = await h.db.automation.create({
      data: {
        workspaceId: "ws", socialAccountId: saved.id, name: "Guide", isActive: true,
        keywords: ["guide"], dmMessage: "Here", openingDmEnabled: true,
      },
    });
    await h.db.deliveryLog.create({
      data: {
        workspaceId: "ws", automationId: automation.id, socialAccountId: saved.id,
        commenterId: "fan", commentId: "c1", commentText: "guide", status: "SENT",
      },
    });
    await deliver({ messaging: [{ sender: { id: "fan" }, read: { mid: "sent-1" } }] });
    expect([...h.jobs.values()][0]).toMatchObject({ data: { fallback: true, userId: "fan" } });
  });

  it("moves an account from the original login without losing its row, and stops the old webhook", async () => {
    const before = await h.db.socialAccount.create({
      data: {
        workspaceId: "ws", platform: "INSTAGRAM", platformUserId: "ig1", username: "shop",
        accessToken: encryptToken("IGAA-old"), metaLogin: null,
      },
    });
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      const target = new URL(String(input));
      if (target.hostname === "graph.instagram.com") {
        calls.push(`${init?.method} ${target.pathname}`);
        return Response.json({ success: true });
      }
      return meta.fetch(input, init);
    });
    await finish();
    expect((await account())).toMatchObject({ id: before.id, metaLogin: "UNIFIED" });
    expect(calls).toEqual([expect.stringMatching(/^DELETE .*\/ig1\/subscribed_apps$/)]);
  });
});

describe("choosing the login", () => {
  const start = async (env: Record<string, string>, query = "") => {
    for (const name of ["META_APP_ID", "META_LOGIN_CONFIG_ID", "FACEBOOK_APP_SECRET", "WEBHOOK_VERIFY_TOKEN", "INSTAGRAM_APP_ID", "INSTAGRAM_APP_SECRET"])
      vi.stubEnv(name, env[name] ?? "");
    vi.stubEnv("NEXTAUTH_SECRET", "s");
    vi.stubEnv("ENCRYPTION_KEY", "a".repeat(64));
    vi.stubEnv("NEXTAUTH_URL", BASE);
    const response = await connect(new Request(`${BASE}/api/instagram/connect${query}`));
    return new URL(response.headers.get("location")!);
  };
  const old = { INSTAGRAM_APP_ID: "1", INSTAGRAM_APP_SECRET: "2", FACEBOOK_APP_SECRET: "3", WEBHOOK_VERIFY_TOKEN: "4" };

  it("keeps the original login for a server set up with it", async () => {
    const to = await start(old, "?publishing=1");
    expect(to.hostname).toBe("www.instagram.com");
    expect(to.searchParams.get("scope")).toContain("instagram_business_content_publish");
  });
  it("uses Unified Login once it is set up, with the original one still reachable", async () => {
    const both = { ...old, META_APP_ID: "111", META_LOGIN_CONFIG_ID: "222" };
    expect((await start(both)).hostname).toBe("www.facebook.com");
    expect((await start(both, "?login=instagram")).hostname).toBe("www.instagram.com");
  });
  it("names the settings that are missing", async () => {
    const to = await start({ META_APP_ID: "111" });
    expect(to.searchParams.get("instagram")).toBe("misconfigured");
    expect(to.searchParams.get("missing")).toContain("META_LOGIN_CONFIG_ID");
    expect(to.searchParams.get("missing")).not.toContain("INSTAGRAM_APP_ID");
  });
});
