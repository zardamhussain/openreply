import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/app/generated/prisma/client";
import { ALL_UNIFIED_PERMISSIONS } from "./helpers/fake-meta";
import { BASE, HOUR, META_ID, switchApp } from "./helpers/switch-app";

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

import { DELETE as deleteConnection, GET as zernioSettings } from "@/app/api/zernio/settings/route";
import { actOnPost } from "@/lib/posts/mutate";
import { processPostJob } from "@/lib/posts/worker";
import { reconcileComments } from "@/lib/polling/comment-reconciler";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("moving an Instagram account between Zernio and Meta", () => {
  const {
    meta, zernio, grant, post, look, toMeta, toZernio, account, everything, schedule, runPostWorker,
    targetOf, runJobs, viaZernio, viaMeta, metaComment, zernioComment,
  } = switchApp(h, url);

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
      expect(meta.state.subscriptions.has(META_ID)).toBe(true);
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
      ["profile", () => { meta.state.fail = (c) => (c.path === `/${META_ID}` ? { code: 190 } : undefined); }],
      ["messages_off", () => { meta.state.accounts.get(META_ID)!.messagesOff = true; }],
      ["campaign_posts", () => { meta.state.media.clear(); }],
      ["unexpected", () => { meta.state.fail = (c) => (/media$/.test(c.path) ? { code: 4 } : undefined); }],
      ["comment_ids", async () => {
        await h.db.deliveryLog.create({ data: { workspaceId: "ws", automationId: "auto", socialAccountId: "acc", commenterId: "fan", commenterName: "fan", commentId: "zernio-number", commentText: "guide", status: "SENT" } });
        meta.state.media.get("post1")!.comments = [metaComment("meta-number")];
      }],
      ["subscribe", () => { meta.state.fail = (c) => (/subscribed_apps/.test(c.path) && c.method === "POST" ? { code: 200 } : undefined); }],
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

    it("goes back to exactly how it was when Zernio refuses to let a post go", async () => {
      await schedule();
      await runPostWorker();
      const before = await everything();
      zernio.state.fail = (c) => (c.method === "PUT" ? 500 : undefined);
      expect(await toMeta(true)).toBe("zernio_schedule");
      expect((await account()).provider).toBe("ZERNIO");
      // An error does not prove that nothing happened, so it is looked at again.
      expect((await look()).busy).toHaveLength(1);
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 7 * 60_000 });
      await runPostWorker();
      expect(await everything()).toEqual(before);
      expect(zernio.state.scheduled()).toHaveLength(1);
      // Meta may keep sending events. They are neither answered nor stored.
      const stored = await h.db.webhookEvent.count();
      await viaMeta.message("meta-mid", new Date());
      await viaMeta.comment("c9");
      expect(h.jobs.size).toBe(0);
      expect(await h.db.webhookEvent.count()).toBe(stored);
    });

    it("leaves other shared accounts alone", async () => {
      meta.state.accounts.set("ig2", { id: "ig2", username: "second" });
      grant({ accounts: [META_ID, "ig2"] });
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
      // Back at once, as the same post there.
      expect(zernio.state.scheduled().map((p) => p.content).sort()).toEqual(["First", "Second"]);
      expect(zernio.state.posts.size).toBe(2);
      expect(await targetOf(first)).toMatchObject({ provider: "ZERNIO", status: "PUBLISHING", publicationGeneration: 1 });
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
      // A message from after the switch no longer counts, and is not kept.
      const kept = await h.db.webhookEvent.count();
      await viaZernio.message("zernio-text", new Date(at.getTime() + 60_000));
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
      ["not_in_zernio", () => { zernio.state.accounts[0].metadata = { instagramScopedId: "17841400000000009" }; }],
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
