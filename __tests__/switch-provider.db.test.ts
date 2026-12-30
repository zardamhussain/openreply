import { createHmac, randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/app/generated/prisma/client";
import { ALL_UNIFIED_PERMISSIONS, fakeMeta } from "./helpers/fake-meta";
import { fakeRedis } from "./helpers/fake-redis";
import { fakeZernioApp } from "./helpers/fake-zernio-app";
import { openTestDatabase } from "./helpers/test-database";

type Job = { id: string; name: string; data: Record<string, unknown>; attemptsMade: number };
const h = vi.hoisted(() => ({
  db: undefined as unknown as PrismaClient,
  role: "OWNER",
  redis: undefined as unknown,
  jobs: new Map<string, unknown>(),
  handle: undefined as unknown,
}));
vi.mock("@/lib/db/client", () => ({
  get prisma() {
    return h.db;
  },
}));
vi.mock("@/lib/auth", () => ({ auth: async () => ({ user: { id: "owner" } }) }));
vi.mock("@/lib/workspace-access", () => ({
  canManageWorkspace: (role: string) => role !== "MEMBER",
  getCurrentWorkspaceContext: async () => ({ workspaceId: "ws", userId: "owner", role: h.role }),
}));
vi.mock("@/lib/ops/worker-health", () => ({ recordWorkerAlert: vi.fn() }));
vi.mock("@/lib/utils/rate-limiter", () => ({
  reserveDMSlot: async () => ({ allowed: true }),
  releaseDMSlot: vi.fn(),
}));
vi.mock("@/lib/queue/client", async (original) => ({
  ...(await original<typeof import("@/lib/queue/client")>()),
  getRedisConnection: () => h.redis,
  getDMQueue: () => ({
    add: async (name: string, data: Record<string, unknown>, options?: { jobId?: string }) => {
      const id = options?.jobId ?? `job${h.jobs.size}`;
      if (!h.jobs.has(id)) h.jobs.set(id, { id, name, data, attemptsMade: 0 });
    },
  }),
}));
vi.mock("bullmq", async (original) => ({
  ...(await original<typeof import("bullmq")>()),
  Worker: class {
    constructor(_name: string, handle: unknown) {
      h.handle = handle;
    }
    on() {}
  },
}));

import { GET as callback } from "@/app/api/instagram/unified/callback/route";
import { GET as preview, POST as startSwitch } from "@/app/api/instagram/switch/route";
import { POST as metaWebhook } from "@/app/api/webhook/route";
import { DELETE as deleteConnection, GET as zernioSettings } from "@/app/api/zernio/settings/route";
import { encryptToken } from "@/lib/meta/oauth";
import { actOnPost, savePost } from "@/lib/posts/mutate";
import { processPostJob } from "@/lib/posts/worker";
import { reconcileComments } from "@/lib/polling/comment-reconciler";
import { createDMWorker } from "@/lib/queue/dm-worker";
import { handleZernioWebhook } from "@/lib/zernio/webhook-handler";

const url = process.env.TEST_DATABASE_URL;
const BASE = "https://app.example.com";
const meta = fakeMeta();
const zernio = fakeZernioApp();
const HOUR = 3_600_000;

describe.skipIf(!url)("moving an Instagram account between Zernio and Meta", () => {
  let test: Awaited<ReturnType<typeof openTestDatabase>>;

  beforeAll(async () => {
    test = await openTestDatabase(url!, "switch");
    h.db = test.db;
    await h.db.user.create({ data: { id: "owner" } });
    await h.db.workspace.create({ data: { id: "ws", name: "ws", ownerId: "owner" } });
    await h.db.workspaceMember.create({ data: { workspaceId: "ws", userId: "owner", role: "OWNER" } });
    createDMWorker();
  }, 60_000);
  afterAll(() => test?.close());

  beforeEach(async () => {
    vi.useRealTimers();
    for (const [name, value] of Object.entries({
      NEXTAUTH_URL: BASE, NEXTAUTH_SECRET: "state-secret", ENCRYPTION_KEY: "a".repeat(64),
      META_APP_ID: "111", META_LOGIN_CONFIG_ID: "222", FACEBOOK_APP_SECRET: "meta-secret",
      INSTAGRAM_APP_SECRET: "",
    }))
      vi.stubEnv(name, value);
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) =>
      new URL(String(input)).hostname === "zernio.com" ? zernio.fetch(input, init) : meta.fetch(input, init)
    );
    for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
    h.role = "OWNER";
    h.redis = fakeRedis();
    h.jobs.clear();
    meta.state.reset();
    zernio.state.reset();
    await h.db.scheduledPost.deleteMany();
    await h.db.socialAccount.deleteMany();
    await h.db.zernioConnection.deleteMany();
    await h.db.webhookEvent.deleteMany();
    await h.db.operationalEvent.deleteMany();
    await h.db.postbackDelivery.deleteMany();

    zernio.state.accounts = [{ _id: "z1", platform: "instagram", profileId: "profile", platformUserId: "ig1", username: "shop" }];
    zernio.state.webhooks = [{ _id: "hook", url: `${BASE}/api/zernio/webhook/ws/zc` }];
    zernio.state.comments.set("post1", []);
    meta.state.accounts.set("ig1", { id: "ig1", username: "shop" });
    meta.state.media.set("post1", { owner: "ig1", comments: [] });
    meta.state.followers.set("fan", true);
    grant();

    await h.db.zernioConnection.create({
      data: { id: "zc", workspaceId: "ws", apiKey: encryptToken("key"), webhookSecret: encryptToken("zernio-secret"), profileId: "profile", webhookId: "hook" },
    });
    await h.db.socialAccount.create({
      data: {
        id: "acc", workspaceId: "ws", platformUserId: "ig1", username: "shop", accessToken: "",
        provider: "ZERNIO", zernioAccountId: "z1", zernioConnectionId: "zc", webhookSubscribed: true,
      },
    });
    await h.db.automation.create({
      data: {
        id: "auto", workspaceId: "ws", socialAccountId: "acc", name: "Guide", postId: "post1", isActive: true,
        keywords: ["guide"], dmMessage: "Here is the guide", dmTriggerEnabled: true,
        createdAt: new Date(Date.now() - 24 * HOUR),
      },
    });
  });

  function grant(token: Partial<Parameters<typeof meta.state.tokens.set>[1]> = {}) {
    meta.state.codes.set("code", "business-token");
    meta.state.tokens.set("business-token", {
      businessId: "biz", permissions: ALL_UNIFIED_PERMISSIONS, accounts: ["ig1"], ...token,
    });
  }
  const post = (body: unknown) =>
    startSwitch(new Request(`${BASE}/api/instagram/switch`, {
      method: "POST", headers: { "content-type": "application/json", origin: BASE }, body: JSON.stringify(body),
    }));
  async function look(to = "META") {
    const response = await preview(new Request(`${BASE}/api/instagram/switch?socialAccountId=acc&to=${to}`));
    return (await response.json()).data;
  }
  async function toMeta(movePosts = false, params: Record<string, string> = { code: "code" }) {
    const { data } = await (await post({ socialAccountId: "acc", to: "META", movePosts })).json();
    const query = new URLSearchParams({ state: new URL(data.authUrl).searchParams.get("state")!, ...params });
    const response = await callback(new NextRequest(`${BASE}/api/instagram/unified/callback?${query}`));
    const to = new URL(response.headers.get("location")!).searchParams;
    return to.get("instagram") === "switched" ? "switched" : to.get("reason");
  }
  async function toZernio() {
    const payload = await (await post({ socialAccountId: "acc", to: "ZERNIO" })).json();
    return payload.success ? "switched" : payload.reason;
  }
  const account = () => h.db.socialAccount.findUniqueOrThrow({ where: { id: "acc" } });
  /** Everything a failed switch must leave alone. */
  const everything = async () => ({
    account: { ...(await account()), updatedAt: null },
    targets: await h.db.scheduledPostTarget.findMany({ orderBy: { id: "asc" } }),
    snapshots: await h.db.providerSnapshot.count(),
  });

  async function schedule(caption = "Later", at = new Date(Date.now() + 2 * HOUR), mimeType = "image/jpeg") {
    const { id } = await savePost({ workspaceId: "ws", userId: "owner" }, {
      idempotencyKey: randomUUID(), intent: "schedule", caption, timezone: "UTC", scheduledAt: at.toISOString(),
      media: [{ url: "https://cdn.example.com/a", mimeType }], targets: [{ socialAccountId: "acc" }],
    });
    return id;
  }
  async function runPostWorker() {
    for (const target of await h.db.scheduledPostTarget.findMany({ include: { post: true } }))
      await processPostJob("publish", { targetId: target.id, postId: target.postId, revision: target.post.revision });
  }
  const targetOf = (postId: string) => h.db.scheduledPostTarget.findFirstOrThrow({ where: { postId } });

  async function runJobs() {
    const handle = h.handle as (job: Job) => Promise<void>;
    const jobs = [...h.jobs.values()] as Job[];
    h.jobs.clear();
    for (const job of jobs) await handle(job);
  }
  function zernioEvent(event: Record<string, unknown>) {
    const body = JSON.stringify({ id: randomUUID(), account: { id: "z1", platform: "instagram" }, ...event });
    return handleZernioWebhook(new Request(`${BASE}/api/zernio/webhook/ws/zc`, {
      method: "POST", body,
      headers: { "x-zernio-signature": createHmac("sha256", "zernio-secret").update(body).digest("hex") },
    }), "ws", "zc");
  }
  function metaEvent(entry: Record<string, unknown>) {
    const body = JSON.stringify({ object: "instagram", entry: [{ id: "ig1", time: 1, ...entry }] });
    return metaWebhook(new NextRequest(`${BASE}/api/webhook`, {
      method: "POST", body,
      headers: { "x-hub-signature-256": `sha256=${createHmac("sha256", "meta-secret").update(body).digest("hex")}` },
    }));
  }
  const viaZernio = {
    comment: (id: string) => zernioEvent({ event: "comment.received", comment: { id, platformPostId: "post1", text: "guide", author: { id: "fan", username: "fan" } } }),
    message: (mid: string, sentAt: Date, extra = {}) => zernioEvent({ event: "message.received", conversation: { id: "zconv", participantId: "fan" },
      message: { platformMessageId: mid, direction: "incoming", text: "guide", sentAt: sentAt.toISOString(), sender: { id: "fan" } }, ...extra }),
    tap: (mid: string, sentAt: Date) => viaZernio.message(mid, sentAt, { metadata: { postbackPayload: "reveal:auto:open" } }),
  };
  const viaMeta = {
    comment: (id: string) => metaEvent({ changes: [{ field: "comments", value: { comment_id: id, text: "guide", from: { id: "fan", username: "fan" }, media: { id: "post1" } } }] }),
    message: (mid: string, at: Date) => metaEvent({ messaging: [{ timestamp: at.getTime(), sender: { id: "fan" }, message: { mid, text: "guide" } }] }),
    tap: (mid: string, at: Date) => metaEvent({ messaging: [{ timestamp: at.getTime(), sender: { id: "fan" }, postback: { mid, payload: "reveal:auto:open" } }] }),
  };
  const metaComment = (id: string, text = "guide") => ({ id, text, timestamp: new Date().toISOString(), from: { id: "fan", username: "fan" } });
  const zernioComment = (id: string) => ({ id, message: "guide", createdTime: new Date().toISOString(), from: { id: "fan", username: "fan" } });

  describe("to Meta", () => {
    it("keeps the account's row and everything attached to it", async () => {
      await h.db.trackedLink.create({ data: { id: "link", workspaceId: "ws", automationId: "auto", slug: "guide", destinationUrl: "https://example.com" } });
      await h.db.linkClick.create({ data: { workspaceId: "ws", automationId: "auto", socialAccountId: "acc", trackedLinkId: "link" } });
      await h.db.followerSnapshot.create({ data: { socialAccountId: "acc", date: new Date("2026-12-01"), followersCount: 5 } });
      await h.db.deliveryLog.create({ data: { workspaceId: "ws", automationId: "auto", socialAccountId: "acc", commenterId: "fan", commentId: "c0", commentText: "guide", status: "SENT" } });
      await h.db.providerSnapshot.create({ data: { workspaceId: "ws", socialAccountId: "acc", kind: "conversations" } });

      expect(await toMeta()).toBe("switched");
      expect(await account()).toMatchObject({
        id: "acc", provider: "META", metaLogin: "UNIFIED", metaBusinessId: "biz", publishingGranted: true,
        webhookSubscribed: true, zernioAccountId: "z1", zernioConnectionId: "zc",
      });
      expect(meta.state.subscriptions.has("ig1")).toBe(true);
      const where = { socialAccountId: "acc" };
      expect(await Promise.all([
        h.db.automation.count({ where: { ...where, isActive: true, postId: "post1" } }), h.db.linkClick.count({ where }),
        h.db.followerSnapshot.count({ where }), h.db.deliveryLog.count({ where }), h.db.trackedLink.count({ where: { slug: "guide" } }),
      ])).toEqual([1, 1, 1, 1, 1]);
      expect(await h.db.providerSnapshot.count()).toBe(0);
      expect(await h.db.operationalEvent.count({ where: { message: "Instagram account switched to Meta" } })).toBe(1);
    });

    it("cannot be finished twice, nor by a member", async () => {
      expect(await toMeta()).toBe("switched");
      expect((await post({ socialAccountId: "acc", to: "META" })).status).toBe(404);
      h.role = "MEMBER";
      expect((await post({ socialAccountId: "acc", to: "ZERNIO" })).status).toBe(403);
    });

    it("says which settings are missing before sending anyone to Meta", async () => {
      vi.stubEnv("META_LOGIN_CONFIG_ID", "");
      expect((await look()).missingSettings).toEqual(["META_LOGIN_CONFIG_ID"]);
      expect((await post({ socialAccountId: "acc", to: "META" })).status).toBe(400);
    });

    const failures: [string, () => void | Promise<void>, Record<string, string>?][] = [
      ["denied", () => {}, { error: "access_denied" }],
      ["login", () => {}, { error_message: "Broken configuration" }],
      ["unexpected", () => {}, { code: "used" }],
      ["unexpected", () => { meta.state.fail = (c) => (c.path === "/debug_token" ? { code: 1 } : undefined); }],
      ["wrong_account", () => { meta.state.accounts.set("ig9", { id: "ig9", username: "other" }); grant({ accounts: ["ig9"] }); }],
      ["id_mismatch", () => { meta.state.accounts.set("ig9", { id: "ig9", username: "Shop" }); grant({ accounts: ["ig9"] }); }],
      ["permissions", () => grant({ permissions: ALL_UNIFIED_PERMISSIONS.slice(0, 3) })],
      ["profile", () => { meta.state.fail = (c) => (c.path === "/ig1" ? { code: 190 } : undefined); }],
      ["messages_off", () => { meta.state.accounts.get("ig1")!.messagesOff = true; }],
      ["campaign_posts", () => { meta.state.media.clear(); }],
      ["unexpected", () => { meta.state.fail = (c) => (/comments/.test(c.path) ? { code: 4 } : undefined); }],
      ["comment_ids", async () => {
        await h.db.deliveryLog.create({ data: { workspaceId: "ws", automationId: "auto", socialAccountId: "acc", commenterId: "fan", commenterName: "fan", commentId: "zernio-number", commentText: "guide", status: "SENT" } });
        meta.state.media.get("post1")!.comments = [metaComment("meta-number")];
      }],
      ["subscribe", () => { meta.state.fail = (c) => (/subscribed_apps/.test(c.path) && c.method === "POST" ? { code: 200 } : undefined); }],
      ["zernio_schedule", () => { zernio.state.fail = (c) => (c.method === "PUT" && c.path.startsWith("/posts/") ? 500 : undefined); }],
    ];
    it.each(failures)("changes nothing when it stops at: %s (%#)", async (reason, arrange, params) => {
      await schedule();
      await runPostWorker();
      await h.db.providerSnapshot.create({ data: { workspaceId: "ws", socialAccountId: "acc", kind: "conversations" } });
      await arrange();
      const before = await everything();
      expect(await toMeta(true, params)).toBe(reason);
      expect(await everything()).toEqual(before);
      expect(zernio.state.scheduled()).toHaveLength(1);
      expect(meta.state.subscriptions.size).toBe(0);
    });

    it("leaves other shared accounts alone", async () => {
      meta.state.accounts.set("ig2", { id: "ig2", username: "second" });
      grant({ accounts: ["ig1", "ig2"] });
      expect(await toMeta()).toBe("switched");
      expect(await h.db.socialAccount.count()).toBe(1);
    });
  });

  describe("scheduled posts", () => {
    it("asks before moving posts from Zernio's schedule, then publishes each once at its time", async () => {
      const id = await schedule("Later", new Date(Date.now() + HOUR));
      await runPostWorker();
      expect(zernio.state.scheduled()).toHaveLength(1);
      expect((await look()).atZernio).toMatchObject([{ id, caption: "Later" }]);

      const before = await everything();
      expect(await toMeta(false)).toBe("posts_waiting");
      expect(await everything()).toEqual(before);

      grant();
      expect(await toMeta(true)).toBe("switched");
      expect(zernio.state.scheduled()).toHaveLength(0);
      expect(await targetOf(id)).toMatchObject({ provider: "META", status: "SCHEDULED", providerPostId: null });
      await runPostWorker();
      expect(meta.state.published).toHaveLength(0);

      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + HOUR + 1000 });
      zernio.state.publishDue(Date.now());
      await runPostWorker();
      await runPostWorker();
      expect(meta.state.published).toHaveLength(1);
      expect([...zernio.state.posts.values()].map((p) => p.status)).toEqual(["draft"]);
      expect(await targetOf(id)).toMatchObject({ status: "PUBLISHED", nativePostId: "published-1" });
    });

    it("gives posts back to Zernio when a later one cannot be taken off", async () => {
      const first = await schedule("First");
      const second = await schedule("Second", new Date(Date.now() + 3 * HOUR));
      await runPostWorker();
      const secondRemote = (await targetOf(second)).providerPostId;
      zernio.state.fail = (c) => (c.method === "PUT" && c.path === `/posts/${secondRemote}` ? 500 : undefined);
      expect(await toMeta(true)).toBe("zernio_schedule");
      expect((await account()).provider).toBe("ZERNIO");
      expect(await targetOf(first)).toMatchObject({ provider: "ZERNIO", status: "SCHEDULED", publicationGeneration: 2 });

      zernio.state.fail = () => undefined;
      await runPostWorker();
      expect(zernio.state.scheduled().map((p) => p.content).sort()).toEqual(["First", "Second"]);
      expect(meta.state.subscriptions.size).toBe(0);
    });

    it("gives posts back when the database refuses to save the switch", async () => {
      await schedule();
      await runPostWorker();
      await h.db.$executeRawUnsafe(`CREATE FUNCTION refuse() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'no'; END $$ LANGUAGE plpgsql`);
      await h.db.$executeRawUnsafe(`CREATE CONSTRAINT TRIGGER refuse AFTER UPDATE ON "SocialAccount" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION refuse()`);
      try {
        expect(await toMeta(true)).toBe("unexpected");
      } finally {
        await h.db.$executeRawUnsafe(`DROP TRIGGER refuse ON "SocialAccount"`);
        await h.db.$executeRawUnsafe(`DROP FUNCTION refuse()`);
      }
      expect((await account()).provider).toBe("ZERNIO");
      await runPostWorker();
      expect(zernio.state.scheduled()).toHaveLength(1);
    });

    it("settles an answer from Zernio that was lost", async () => {
      await schedule();
      await runPostWorker();
      let lost = 0;
      zernio.state.lose = (c) => c.method === "PUT" && c.path.startsWith("/posts/") && lost++ === 0;
      expect(await toMeta(true)).toBe("switched");
      expect(zernio.state.scheduled()).toHaveLength(0);
    });

    it("waits for a post that is due in minutes or being published", async () => {
      const id = await schedule("Soon", new Date(Date.now() + 5 * 60_000));
      await runPostWorker();
      expect((await look()).busy).toMatchObject([{ id }]);
      expect(await toMeta(true)).toBe("posts_busy");

      await h.db.scheduledPost.updateMany({ data: { scheduledAt: new Date(Date.now() + HOUR) } });
      await h.db.scheduledPostTarget.updateMany({ data: { leaseToken: "worker", leaseUntil: new Date(Date.now() + 60_000) } });
      grant();
      expect(await toMeta(true)).toBe("posts_busy");
      expect((await account()).provider).toBe("ZERNIO");
      expect(zernio.state.scheduled()).toHaveLength(1);
    });

    it("refuses a post Meta cannot publish, and names it", async () => {
      const id = await schedule("Drawing", undefined, "image/png");
      await runPostWorker();
      expect((await look()).unsupported).toMatchObject([{ id }]);
      expect(await toMeta(true)).toBe("posts_unsupported");
      expect(zernio.state.scheduled()).toHaveLength(1);
    });

    it("never publishes a post again when its outcome is unknown", async () => {
      const id = await schedule();
      await h.db.scheduledPostTarget.updateMany({ data: { status: "PUBLICATION_UNKNOWN", nextAttemptAt: null, containerId: "op" } });
      expect((await look()).unconfirmed).toMatchObject([{ id }]);
      expect(await toMeta()).toBe("switched");
      const target = await targetOf(id);
      await actOnPost({ workspaceId: "ws", userId: "owner" }, id, { action: "reconcile", targetId: target.id, revision: 1 });
      await runPostWorker();
      expect(await targetOf(id)).toMatchObject({ status: "PUBLICATION_UNKNOWN", nextAttemptAt: null });
      expect(meta.state.published).toHaveLength(0);
      expect(zernio.state.posts.size).toBe(0);
    });

    it("gives a post saved during the switch to Meta", async () => {
      await schedule("Waiting");
      await runPostWorker();
      let release = () => {};
      zernio.state.hold = new Promise<void>((resolve) => { release = resolve; });
      const switching = toMeta(true);
      await vi.waitFor(() => expect(zernio.state.calls.some((c) => c.method === "PUT")).toBe(true), 5000);
      let saved = false;
      const saving = schedule("New").then((id) => { saved = true; return id; });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(saved).toBe(false);
      release();
      expect(await switching).toBe("switched");
      expect(await targetOf(await saving)).toMatchObject({ provider: "META", status: "SCHEDULED" });
      await runPostWorker();
      expect(zernio.state.scheduled()).toHaveLength(0);
    });

    it("starts the campaign of a post that Zernio published before the switch", async () => {
      const id = await schedule();
      await h.db.scheduledPostTarget.updateMany({
        data: {
          status: "PUBLISHED", nativePostId: "post1", publishedAt: new Date(), postUrl: "https://www.instagram.com/p/x/",
          campaignStatus: "PENDING", campaignConfig: { version: 1, name: "Late", keywords: ["late"], dmMessage: "Hi" },
        },
      });
      expect(await toMeta()).toBe("switched");
      const target = await targetOf(id);
      await processPostJob("activate", { targetId: target.id, postId: id, revision: 1 });
      expect(await targetOf(id)).toMatchObject({ campaignStatus: "ACTIVE" });
    });
  });

  describe("comments and messages", () => {
    it("answers a comment reported by both, and seen again by the sweep, once", async () => {
      await viaZernio.comment("c1");
      await runJobs();
      expect(zernio.state.sends).toHaveLength(1);
      meta.state.media.get("post1")!.comments = [metaComment("c1")];
      expect(await toMeta()).toBe("switched");
      await viaMeta.comment("c1");
      await viaZernio.comment("c1");
      await reconcileComments();
      await runJobs();
      expect(zernio.state.sends).toHaveLength(1);
      expect(meta.state.messages).toHaveLength(0);
    });

    it("answers a comment that only reached the side not in charge", async () => {
      await viaMeta.comment("c2");
      expect(h.jobs.size).toBe(0);
      expect(await toMeta()).toBe("switched");
      await viaZernio.comment("c2");
      expect(h.jobs.size).toBe(0);
      meta.state.media.get("post1")!.comments = [metaComment("c2")];
      await reconcileComments();
      await runJobs();
      await viaMeta.comment("c2");
      await runJobs();
      expect(meta.state.messages).toHaveLength(1);
      expect(zernio.state.sends).toHaveLength(0);
    });

    it("finishes a queued answer through the connection in charge", async () => {
      await viaZernio.comment("c3");
      expect(await toMeta()).toBe("switched");
      await runJobs();
      expect(meta.state.messages).toHaveLength(1);
      expect(zernio.state.sends).toHaveLength(0);
    });

    it("answers a DM once when Zernio reported it before and Meta after the switch", async () => {
      const at = new Date();
      await viaZernio.message("zernio-mid", at);
      expect(await toMeta()).toBe("switched");
      await viaMeta.message("meta-mid", new Date(at.getTime() + 900));
      expect(h.jobs.size).toBe(1);
      await runJobs();
      expect(meta.state.messages).toHaveLength(1);
      // The same words later are a new message.
      await viaMeta.message("meta-mid-2", new Date(at.getTime() + 120_000));
      await runJobs();
      expect(meta.state.messages).toHaveLength(2);
    });

    it("still answers taps on buttons in DMs that Zernio sent, once", async () => {
      expect(await toMeta()).toBe("switched");
      const at = new Date();
      await viaZernio.tap("zernio-tap", at);
      await viaMeta.tap("meta-tap", at);
      await runJobs();
      expect(meta.state.messages).toHaveLength(1);
      expect(zernio.state.sends).toHaveLength(0);
      // Anything else from Zernio no longer counts, and is not kept.
      const kept = await h.db.webhookEvent.count();
      await viaZernio.message("zernio-text", at);
      expect(h.jobs.size).toBe(0);
      expect(await h.db.webhookEvent.count()).toBe(kept);
    });
  });

  describe("back to Zernio", () => {
    beforeEach(async () => {
      expect(await toMeta()).toBe("switched");
      zernio.state.calls = [];
    });

    it("returns with its posts, and Meta's token is gone", async () => {
      const id = await schedule("Later", new Date(Date.now() + HOUR), "image/jpeg");
      expect(await toZernio()).toBe("switched");
      expect(await account()).toMatchObject({
        id: "acc", provider: "ZERNIO", zernioAccountId: "z1", accessToken: "", metaBusinessId: null, tokenExpiresAt: null,
      });
      await runPostWorker();
      expect(zernio.state.scheduled()).toHaveLength(1);
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + HOUR + 1000 });
      zernio.state.publishDue(Date.now());
      await runPostWorker();
      expect((await targetOf(id)).status).toBe("PUBLISHED");
      expect(meta.state.published).toHaveLength(0);
    });

    it("answers comments through Zernio again, and taps on DMs that Meta sent once", async () => {
      meta.state.media.get("post1")!.comments = [metaComment("c1")];
      await viaMeta.comment("c1");
      await runJobs();
      expect(meta.state.messages).toHaveLength(1);
      zernio.state.comments.set("post1", [zernioComment("c1")]);
      expect(await toZernio()).toBe("switched");
      await viaZernio.comment("c1");
      await viaMeta.comment("c4");
      await reconcileComments();
      expect((await runJobs(), zernio.state.sends)).toHaveLength(0);
      await viaZernio.comment("c5");
      const at = new Date();
      await viaMeta.tap("meta-tap", at);
      await viaZernio.tap("zernio-tap", at);
      await runJobs();
      expect(zernio.state.sends).toHaveLength(2);
      expect(meta.state.messages).toHaveLength(1);
    });

    it("finds the account again after it was reconnected in Zernio", async () => {
      zernio.state.accounts[0]._id = "z2";
      expect(await toZernio()).toBe("switched");
      expect((await account()).zernioAccountId).toBe("z2");
    });

    it.each<[string, () => void | Promise<unknown>]>([
      ["not_in_zernio", () => { zernio.state.accounts = []; }],
      ["not_in_zernio", () => { zernio.state.accounts[0].platformUserId = "ig9"; }],
      ["zernio_health", () => { zernio.state.accounts[0].canPost = false; }],
      ["zernio_unreachable", () => { zernio.state.fail = (c) => (c.path === "/accounts" ? 500 : undefined); }],
      ["zernio_unreachable", () => { zernio.state.fail = (c) => (c.path === "/webhooks/settings" ? 500 : undefined); }],
      ["campaign_posts", () => { zernio.state.comments.clear(); }],
      ["posts_busy", async () => {
        await schedule();
        await h.db.scheduledPostTarget.updateMany({ data: { status: "PREPARING", leaseUntil: new Date(Date.now() + 60_000) } });
      }],
    ])("changes nothing when it stops at: %s (%#)", async (reason, arrange) => {
      await arrange();
      const before = await everything();
      expect(await toZernio()).toBe(reason);
      expect(await everything()).toEqual(before);
      expect((await account()).provider).toBe("META");
    });

    it("lets the Zernio connection go while the account runs through Meta", async () => {
      const settings = await (await zernioSettings(new Request(`${BASE}/api/zernio/settings`))).json();
      expect(settings.data.connections[0].accounts).toMatchObject([{ id: "z1", connected: false, movedToMeta: true }]);
      const response = await deleteConnection(new Request(`${BASE}/api/zernio/settings`, {
        method: "DELETE", headers: { "content-type": "application/json", origin: BASE }, body: JSON.stringify({ connectionId: "zc" }),
      }));
      expect(response.status).toBe(200);
      expect(await toZernio()).toBe("not_in_zernio");
      expect((await account()).provider).toBe("META");
    });
  });
});
