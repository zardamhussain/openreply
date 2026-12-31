import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/app/generated/prisma/client";
import { encryptToken } from "@/lib/meta/oauth";
import { BASE, HOUR, META_ID, switchApp, ZERNIO_ID } from "./helpers/switch-app";

const h = vi.hoisted(() => ({
  db: undefined as unknown as PrismaClient,
  role: "OWNER",
  redis: undefined as unknown,
  jobs: new Map<string, unknown>(),
  slots: [] as string[],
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
  reserveDMSlot: async (key: string) => (h.slots.push(key), { allowed: true }),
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

import { GET as startConnect } from "@/app/api/instagram/connect/route";
import { GET as unifiedCallback } from "@/app/api/instagram/unified/callback/route";
import { POST as importAccount } from "@/app/api/zernio/accounts/route";
import { reconcileComments } from "@/lib/polling/comment-reconciler";

const url = process.env.TEST_DATABASE_URL;
const OTHER_ID = "17841400000000009";
const DAY = 24 * HOUR;

/** Zernio and Meta give one account two IDs, and may do so with posts, comments and people. */
describe.skipIf(!url)("an account that Zernio and Meta know by different IDs", () => {
  const {
    meta, zernio, grant, look, toMeta, toZernio, account, everything, schedule, runPostWorker, targetOf, runJobs,
    metaEvent, viaZernio, viaMeta, metaComment, zernioComment, post,
  } = switchApp(h, url);

  const events = (part: string) => h.db.operationalEvent.findMany({ where: { message: { contains: part } } });
  const reached = () => ({ zernio: zernio.state.sends.map((s) => s.path), meta: meta.state.messages.map((m) => m.recipient) });
  const noMetadata = () => { zernio.state.accounts[0].metadata = undefined; };
  /** The same posts on both sides, with whatever IDs each uses. */
  function posts(count: number, { metaCode = (i: number) => `code${i}`, owner = META_ID } = {}) {
    for (let i = 0; i < count; i++) {
      const at = Date.now() - (i + 1) * DAY;
      zernio.state.comments.set(`zp${i}`, []);
      zernio.state.media.set(`zp${i}`, { code: `code${i}`, at });
      meta.state.media.set(`mp${i}`, { owner, code: metaCode(i), at, ...(owner === META_ID ? {} : { with: META_ID }) });
    }
    zernio.state.media.set("post1", { at: Date.now() - 30 * DAY });
    meta.state.media.get("post1")!.at = Date.now() - 30 * DAY;
  }
  async function refused(reason: string) {
    const before = await everything();
    expect(await toMeta()).toBe(reason);
    expect(await everything()).toEqual(before);
    expect(meta.state.subscriptions.size).toBe(0);
  }

  describe("proving that it is the same account", () => {
    it("takes Meta's ID that Zernio reports, and stores both", async () => {
      expect(await toMeta()).toBe("switched");
      expect(await account()).toMatchObject({ platformUserId: META_ID, instagramId: META_ID, zernioUserId: ZERNIO_ID });
      expect([...meta.state.subscriptions.keys()]).toEqual([META_ID]);
      expect(meta.state.calls.some((c) => c.path.includes(ZERNIO_ID))).toBe(false);
    });

    it("does not mind that the account was renamed in the meantime", async () => {
      meta.state.accounts.get(META_ID)!.username = "new.name";
      expect(await toMeta()).toBe("switched");
      expect(await account()).toMatchObject({ platformUserId: META_ID, username: "new.name" });
    });

    it("refuses an account that took over the name", async () => {
      meta.state.accounts.set(OTHER_ID, { id: OTHER_ID, username: "shop" });
      grant({ accounts: [OTHER_ID] });
      await refused("id_mismatch");
    });

    it("never compares posts when Zernio names another account", async () => {
      posts(5);
      zernio.state.accounts[0].metadata = { instagramScopedId: OTHER_ID };
      await refused("id_mismatch");
    });

    it("refuses when another account sits in this one's place in Zernio", async () => {
      noMetadata();
      posts(5);
      zernio.state.accounts[0].platformUserId = "28000000000000002";
      await refused("id_mismatch");
    });

    it("accepts Zernio's Facebook Login, where both use one ID", async () => {
      Object.assign(zernio.state.accounts[0], { platformUserId: META_ID, metadata: { loginMethod: "facebook_login" } });
      await h.db.socialAccount.update({ where: { id: "acc" }, data: { platformUserId: META_ID } });
      expect(await toMeta()).toBe("switched");
      expect(await account()).toMatchObject({ platformUserId: META_ID, zernioUserId: META_ID });
      expect(await toZernio()).toBe("switched");
    });

    describe("when Zernio does not report Meta's ID", () => {
      beforeEach(noMetadata);

      it("compares the newest posts by address and time", async () => {
        posts(4);
        expect(await toMeta()).toBe("switched");
        expect((await events("switched to Meta"))[0].payload).toMatchObject({ proof: "posts" });
      });

      it("refuses with too few posts, and says what to do", async () => {
        posts(1);
        await refused("not_proven");
      });

      it("refuses when one post differs", async () => {
        posts(5, { metaCode: (i) => (i === 2 ? "someone-elses" : `code${i}`) });
        await refused("id_mismatch");
      });

      it("refuses when Zernio has a newer post that Meta does not", async () => {
        posts(5);
        zernio.state.comments.set("extra", []);
        zernio.state.media.set("extra", { code: "extra", at: Date.now() - HOUR });
        await refused("id_mismatch");
      });

      it("does not count posts that someone else published together with the account", async () => {
        posts(5, { owner: OTHER_ID });
        await refused("not_proven");
      });

      it("does not go by an ID of an unknown kind", async () => {
        zernio.state.accounts[0].metadata = { instagramScopedId: ZERNIO_ID };
        await refused("not_proven");
      });
    });

    it("needs Zernio's answer once, and can do without it later", async () => {
      zernio.state.fail = (c) => (c.path === "/accounts" ? 500 : undefined);
      await refused("zernio_unreachable");
      zernio.state.fail = () => undefined;
      grant();
      expect(await toMeta()).toBe("switched");
      expect(await toZernio()).toBe("switched");
      zernio.state.fail = (c) => (c.path === "/accounts" ? 500 : undefined);
      grant();
      expect(await toMeta()).toBe("switched");
    });
  });

  it("refuses when Zernio later names another account than the one stored", async () => {
    await toMeta();
    await toZernio();
    zernio.state.accounts[0].metadata = { instagramScopedId: OTHER_ID };
    grant();
    expect(await toMeta()).toBe("id_mismatch");
  });

  describe("going back", () => {
    it("restores Zernio's ID and can be repeated", async () => {
      for (let i = 0; i < 2; i++) {
        grant();
        expect(await toMeta()).toBe("switched");
        expect(await toZernio()).toBe("switched");
        expect(await account()).toMatchObject({
          provider: "ZERNIO", platformUserId: ZERNIO_ID, zernioUserId: ZERNIO_ID, instagramId: META_ID, zernioAccountId: "z1",
        });
      }
    });

    it("finds the account when it was connected in Zernio anew with another ID", async () => {
      await toMeta();
      Object.assign(zernio.state.accounts[0], { _id: "z2", platformUserId: "28000000000000005" });
      expect(await toZernio()).toBe("switched");
      expect(await account()).toMatchObject({ platformUserId: "28000000000000005", zernioAccountId: "z2" });
    });

    it("does not take another account with Zernio's old ID", async () => {
      await toMeta();
      zernio.state.accounts[0].metadata = { instagramScopedId: OTHER_ID };
      expect(await toZernio()).toBe("not_in_zernio");
    });
  });

  describe("connecting it a second time", () => {
    async function connect(accounts = [META_ID], code = "code2") {
      meta.state.codes.set(code, `${code}-token`);
      meta.state.tokens.set(`${code}-token`, { ...meta.state.tokens.get("business-token")!, accounts });
      const start = await startConnect(new Request(`${BASE}/api/instagram/connect`));
      const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
      const response = await unifiedCallback(new NextRequest(
        `${BASE}/api/instagram/unified/callback?${new URLSearchParams({ state, code })}`
      ));
      const to = new URL(response.headers.get("location")!);
      return to.searchParams.get("instagram") ?? to.pathname;
    }
    const addFromZernio = (accountId = "z1") =>
      importAccount(new Request(`${BASE}/api/zernio/accounts`, {
        method: "POST", headers: { "content-type": "application/json", origin: BASE },
        body: JSON.stringify({ connectionId: "zc", accountId }),
      })).then(async (r) => ({ status: r.status, ...(await r.json()) }));
    const rows = () => h.db.socialAccount.count();
    async function otherWorkspace() {
      await h.db.workspace.upsert({ where: { id: "ws2" }, create: { id: "ws2", name: "ws2", ownerId: "owner" }, update: {} });
      return "ws2";
    }

    it("through Meta leads to the switch, although the stored ID is another one", async () => {
      expect(await connect()).toBe("on_zernio");
      expect(await rows()).toBe(1);
      expect(await account()).toMatchObject({ provider: "ZERNIO", platformUserId: ZERNIO_ID, instagramId: META_ID });
      expect(meta.state.subscriptions.size).toBe(0);
    });

    it("also after it was renamed", async () => {
      meta.state.accounts.get(META_ID)!.username = "renamed";
      expect(await connect()).toBe("on_zernio");
    });

    it("is recognised in another workspace", async () => {
      const workspaceId = await otherWorkspace();
      await h.db.zernioConnection.update({ where: { id: "zc" }, data: { workspaceId } });
      await h.db.automation.updateMany({ data: { workspaceId } });
      await h.db.socialAccount.update({ where: { id: "acc" }, data: { workspaceId } });
      expect(await connect()).toBe("already_connected");
      expect(await rows()).toBe(1);
    });

    it("is refused by name while Zernio does not say which account it is", async () => {
      noMetadata();
      expect(await connect()).toBe("on_zernio");
      zernio.state.fail = (c) => (c.path === "/accounts" ? 500 : undefined);
      expect(await connect()).toBe("on_zernio");
      expect(await rows()).toBe(1);
    });

    it("leaves a different account alone", async () => {
      meta.state.accounts.set(OTHER_ID, { id: OTHER_ID, username: "second" });
      expect(await connect([OTHER_ID])).toBe("/dashboard");
      expect(await h.db.socialAccount.findFirst({ where: { platformUserId: OTHER_ID } })).toMatchObject({ instagramId: OTHER_ID });
    });

    it("from Zernio leads back to the switch while Meta is in charge", async () => {
      await toMeta();
      const answer = await addFromZernio();
      expect(answer).toMatchObject({ status: 409, error: expect.stringContaining("Switch back to Zernio") });
      expect(await rows()).toBe(1);
    });

    it("from Zernio is refused for an account that was connected directly", async () => {
      await h.db.socialAccount.deleteMany();
      expect(await connect()).toBe("/dashboard");
      expect((await addFromZernio()).status).toBe(409);
      noMetadata();
      expect(await addFromZernio()).toMatchObject({ status: 409, error: expect.stringContaining("Reconnect") });
      expect(await rows()).toBe(1);
    });

    it("from Zernio stores both IDs, and importing again changes nothing", async () => {
      await h.db.socialAccount.deleteMany();
      for (let i = 0; i < 2; i++) expect((await addFromZernio()).status).toBe(200);
      expect(await h.db.socialAccount.findMany()).toMatchObject([
        { platformUserId: ZERNIO_ID, zernioUserId: ZERNIO_ID, instagramId: META_ID },
      ]);
    });

    it("from both sides at once leaves one connection", async () => {
      for (let i = 0; i < 5; i++) {
        await h.db.socialAccount.deleteMany();
        await Promise.all([connect([META_ID], `race${i}`), addFromZernio()]);
        expect(await rows()).toBe(1);
      }
    });

    it("stops the switch when a second copy exists already, in any workspace", async () => {
      await h.db.socialAccount.create({ data: {
        workspaceId: await otherWorkspace(), platformUserId: META_ID, username: "shop", accessToken: encryptToken("x"),
      } });
      await refused("already_connected");
    });

    it("stops the switch when the copy appears in the last moment, and puts posts back", async () => {
      await schedule();
      await runPostWorker();
      const workspaceId = await otherWorkspace();
      const original = meta.state.fail;
      meta.state.fail = (c) => {
        // Not awaited: it lands while the switch still checks.
        if (c.path.endsWith("/conversations"))
          void h.db.socialAccount.create({ data: { workspaceId, platformUserId: META_ID, username: "x", accessToken: "" } }).catch(() => {});
        return original(c);
      };
      expect(await toMeta(true)).toBe("already_connected");
      expect((await account()).provider).toBe("ZERNIO");
      await runPostWorker();
      expect(zernio.state.scheduled()).toHaveLength(1);
    });
  });

  describe("webhooks from both sides", () => {
    it("reach the one account, before and after the switch", async () => {
      h.slots.length = 0;
      await viaZernio.comment("c1");
      expect([...h.jobs.values()]).toMatchObject([{ data: { accountConnectionId: "acc", instagramAccountId: ZERNIO_ID } }]);
      await runJobs();
      expect(zernio.state.sends).toHaveLength(1);
      meta.state.media.get("post1")!.comments = [metaComment("c1")];
      expect(await toMeta()).toBe("switched");
      await viaMeta.comment("c1");
      await viaMeta.comment("c2");
      await viaZernio.comment("c2");
      await runJobs();
      expect(zernio.state.sends).toHaveLength(1);
      expect(meta.state.messages).toHaveLength(1);
      // One hourly limit for both.
      expect(h.slots).toEqual([ZERNIO_ID, ZERNIO_ID]);
      zernio.state.comments.set("post1", [zernioComment("c1"), zernioComment("c2")]);
      expect(await toZernio()).toBe("switched");
      await viaMeta.comment("c3");
      await viaZernio.comment("c3");
      await viaZernio.comment("c2");
      await runJobs();
      expect(zernio.state.sends).toHaveLength(2);
    });

    it("never answers the account's own comments, under either ID or name", async () => {
      await h.db.automation.updateMany({ data: { matchAnyWord: true } });
      const own = (id: string, from: string) => ({ ...metaComment(id), from: { id: from } });
      expect(await toMeta()).toBe("switched");
      meta.state.media.get("post1")!.comments = [own("o1", META_ID), own("o2", ZERNIO_ID)];
      await reconcileComments();
      expect(h.jobs.size).toBe(0);
      await metaEvent({ changes: [{ field: "comments", value: { comment_id: "o3", text: "guide", from: { id: ZERNIO_ID }, media: { id: "post1" } } }] });
      await runJobs();
      expect(meta.state.messages).toHaveLength(0);
    });

    it("starts the read fallback of the account's own campaigns only", async () => {
      await h.db.automation.updateMany({ data: { openingDmEnabled: true } });
      expect(await toMeta()).toBe("switched");
      await h.db.deliveryLog.create({ data: {
        workspaceId: "ws", automationId: "auto", socialAccountId: "acc", commenterId: "fan", commentId: "c0", commentText: "guide", status: "SENT",
      } });
      await metaEvent({ messaging: [{ sender: { id: "fan" }, read: { mid: "m" } }] });
      expect([...h.jobs.values()]).toMatchObject([{ data: { fallback: true, side: "META" } }]);
    });
  });

  describe("people with other IDs at Meta", () => {
    /** ann and bob, as each inbox lists them. */
    function people(same = false) {
      zernio.state.people = { ann: "z-ann", bob: "z-bob" };
      meta.state.people = same ? { ann: "z-ann", bob: "z-bob" } : { ann: "m-ann", bob: "m-bob" };
    }
    const tapAtMeta = (id: string, mid: string, at = new Date()) =>
      metaEvent({ messaging: [{ timestamp: at.getTime(), sender: { id }, postback: { mid, payload: "reveal:auto:open" } }] });
    const followUps = () => h.db.automation.updateMany({ data: { followUpEnabled: true, followUpMessage: "Thanks!", followUpDelayMinutes: 30 } });
    const named = (id: string, name: string) => h.db.deliveryLog.create({ data: {
      workspaceId: "ws", automationId: "auto", socialAccountId: "acc", commenterId: id, commenterName: name,
      commentId: `dm:${id}`, commentText: "hi", status: "FAILED", errorMessage: "x",
    } });

    it("are told apart from the account itself, which is in every conversation", async () => {
      zernio.state.people = { ann: "z-ann", shop: "scoped-otherwise" };
      meta.state.people = { ann: "m-ann", shop: META_ID, Shop: "another" };
      expect(await toMeta()).toBe("switched");
      // One name is not enough to say so, and the account's own does not count.
      expect((await account()).personIdsMatch).toBe(null);
    });

    it.each([["unknown", false], ["different", true]])(
      "a follow-up and a tap from before the switch go out through Zernio when the IDs are %s", async (_name, compared) => {
        await followUps();
        await viaZernio.tap("tap1", new Date(Date.now() - 60_000));
        await runJobs();
        const [followUp] = [...h.jobs.values()];
        expect(followUp).toMatchObject({ data: { userId: "fan", side: "ZERNIO", conversationId: "zconv" } });
        await viaZernio.tap("tap2", new Date());
        if (compared) people();
        expect(await toMeta()).toBe("switched");
        zernio.state.sends = [];
        await runJobs();
        expect(reached()).toEqual({ zernio: Array(2).fill("/inbox/conversations/zconv/messages"), meta: [] });
      });

    it("the same for jobs that an older version queued", async () => {
      await followUps();
      h.jobs.set("old", { id: "old", name: "send-followup", attemptsMade: 0, data: {
        instagramAccountId: ZERNIO_ID, accountConnectionId: "acc", userId: "fan", automationId: "auto", conversationId: "zconv",
      } });
      const { FOLLOWUP_JOB_NAME } = await import("@/lib/queue/client");
      (h.jobs.get("old") as { name: string }).name = FOLLOWUP_JOB_NAME;
      expect(await toMeta()).toBe("switched");
      await runJobs();
      expect(reached()).toEqual({ zernio: ["/inbox/conversations/zconv/messages"], meta: [] });
    });

    it("go through Meta when both sides use the same IDs", async () => {
      await followUps();
      await viaZernio.tap("tap1", new Date(Date.now() - 60_000));
      await runJobs();
      people(true);
      expect(await toMeta()).toBe("switched");
      zernio.state.sends = [];
      await runJobs();
      expect(reached()).toEqual({ zernio: [], meta: [{ id: "fan" }] });
    });

    it("a tap that only Zernio reports after the switch is answered through Zernio", async () => {
      people();
      expect(await toMeta()).toBe("switched");
      expect((await account()).personIdsMatch).toBe(false);
      await viaZernio.tap("late", new Date());
      await runJobs();
      expect(reached()).toEqual({ zernio: ["/inbox/conversations/zconv/messages"], meta: [] });
    });

    it("a tap that both report is answered once", async () => {
      people();
      expect(await toMeta()).toBe("switched");
      const at = new Date();
      await viaZernio.tap("a", at);
      await tapAtMeta("m-ann", "b", at);
      await runJobs();
      expect(reached()).toEqual({ zernio: [], meta: [{ id: "m-ann" }] });
    });

    it("nobody is thanked twice", async () => {
      await followUps();
      people();
      await named("fan", "Ann");
      await viaZernio.tap("tap1", new Date(Date.now() - 60_000));
      await runJobs();
      await runJobs();
      expect(zernio.state.sends).toHaveLength(2);
      expect(await toMeta()).toBe("switched");
      await named("m-ann", "ann");
      await named("m-bob", "bob");
      await tapAtMeta("m-ann", "t2", new Date(Date.now() + 60_000));
      await tapAtMeta("m-bob", "t3", new Date(Date.now() + 120_000));
      await runJobs();
      await runJobs();
      // Two links, and the thanks for bob only.
      expect(meta.state.messages.map((m) => m.recipient)).toEqual([{ id: "m-ann" }, { id: "m-bob" }, { id: "m-bob" }]);
    });

    it("a read fallback from before the switch is dropped rather than sent twice", async () => {
      const { POSTBACK_JOB_NAME } = await import("@/lib/queue/client");
      const fallback = { id: "f", name: POSTBACK_JOB_NAME, attemptsMade: 0, data: {
        instagramAccountId: ZERNIO_ID, accountConnectionId: "acc", userId: "fan", payload: "reveal:auto", fallback: true,
      } };
      expect(await toMeta()).toBe("switched");
      h.jobs.set("f", fallback);
      await runJobs();
      expect(reached()).toEqual({ zernio: [], meta: [] });
    });

    it("after switching back, a tap that only Meta knows about reaches nobody else", async () => {
      people();
      await toMeta();
      await toZernio();
      await tapAtMeta("m-ann", "t");
      await runJobs();
      expect(reached()).toEqual({ zernio: [], meta: [] });
    });
  });

  describe("posts with other IDs at Meta", () => {
    beforeEach(async () => {
      meta.state.media.clear();
      meta.state.media.set("m-post1", { owner: META_ID, code: "post1", comments: [] });
    });

    it("moves campaigns to the new ID by the post's address, and back", async () => {
      await h.db.automation.create({ data: {
        workspaceId: "ws", socialAccountId: "acc", name: "Paused", postId: "post1", isActive: false, keywords: ["x"], dmMessage: "x",
      } });
      expect(await toMeta()).toBe("switched");
      expect((await h.db.automation.findMany()).map((a) => a.postId)).toEqual(["m-post1", "m-post1"]);
      await metaEvent({ changes: [{ field: "comments", value: { comment_id: "c", text: "guide", from: { id: "fan", username: "fan" }, media: { id: "m-post1" } } }] });
      await runJobs();
      expect(meta.state.messages).toHaveLength(1);
      meta.state.media.get("m-post1")!.comments = [];
      await h.db.deliveryLog.deleteMany();
      expect(await toZernio()).toBe("switched");
      expect((await h.db.automation.findMany()).map((a) => a.postId)).toEqual(["post1", "post1"]);
    });

    it("moves a published post whose campaign has not started", async () => {
      await h.db.automation.deleteMany();
      const id = await schedule();
      await h.db.scheduledPostTarget.updateMany({ data: {
        status: "PUBLISHED", nativePostId: "post1", publishedAt: new Date(), postUrl: "https://www.instagram.com/reel/post1/",
        campaignStatus: "PENDING", campaignConfig: { version: 1, name: "Late", keywords: ["late"], dmMessage: "Hi" },
      } });
      expect(await toMeta()).toBe("switched");
      expect(await targetOf(id)).toMatchObject({ nativePostId: "m-post1" });
    });

    it("refuses and names the campaigns whose post is not there, although others are fine", async () => {
      zernio.state.comments.set("post2", []);
      await h.db.automation.create({ data: {
        workspaceId: "ws", socialAccountId: "acc", name: "Lost one", postId: "post2", isActive: true, keywords: ["x"], dmMessage: "x",
      } });
      const before = await everything();
      const { data } = await (await post({ socialAccountId: "acc", to: "META" })).json();
      const state = new URL(data.authUrl).searchParams.get("state")!;
      const response = await unifiedCallback(new NextRequest(
        `${BASE}/api/instagram/unified/callback?${new URLSearchParams({ state, code: "code" })}`));
      const to = new URL(response.headers.get("location")!).searchParams;
      expect([to.get("reason"), to.getAll("name")]).toEqual(["campaign_posts", ["Lost one"]]);
      expect(await everything()).toEqual(before);
      expect((await h.db.automation.findMany()).map((a) => a.postId).sort()).toEqual(["post1", "post2"]);
    });

    it("goes by the address when Zernio answers for a post it does not have", async () => {
      expect(await toMeta()).toBe("switched");
      // An empty list of comments instead of an error.
      const get = zernio.state.comments.has.bind(zernio.state.comments);
      zernio.state.comments.has = (id) => id === "m-post1" || get(id);
      expect(await toZernio()).toBe("switched");
      expect((await h.db.automation.findFirstOrThrow()).postId).toBe("post1");
      zernio.state.comments.has = get;
    });

    it("leaves a campaign alone whose post was deleted on Instagram", async () => {
      await h.db.automation.create({ data: {
        workspaceId: "ws", socialAccountId: "acc", name: "Old", postId: "deleted", isActive: true, keywords: ["x"], dmMessage: "x",
      } });
      expect(await toMeta()).toBe("switched");
      expect(await h.db.automation.count({ where: { postId: "deleted" } })).toBe(1);
    });

    it("does not take a post that another account published", async () => {
      meta.state.media.set("post1", { owner: OTHER_ID });
      meta.state.media.delete("m-post1");
      grant({ accounts: [META_ID, OTHER_ID] });
      meta.state.accounts.set(OTHER_ID, { id: OTHER_ID, username: "other" });
      expect(await toMeta()).toBe("campaign_posts");
    });
  });

  describe("comments with other IDs at Meta", () => {
    const answered = (commentId: string, minutesAgo = 60, name = "fan") => h.db.deliveryLog.create({ data: {
      workspaceId: "ws", automationId: "auto", socialAccountId: "acc", commenterId: "fan", commenterName: name,
      commentId, commentText: "guide", status: "SENT", createdAt: new Date(Date.now() - minutesAgo * 60_000),
    } });

    it("asks Meta for a comment that was answered, and goes on when it knows it", async () => {
      await answered("c1");
      // On a post that no campaign watches any more.
      meta.state.media.set("elsewhere", { owner: META_ID, comments: [metaComment("c1")] });
      expect(await toMeta()).toBe("switched");
      expect((await events("switched to Meta"))[0].payload).toMatchObject({ comments: "same" });
    });

    it("refuses when Zernio lists an answered comment that Meta does not know", async () => {
      await answered("z-c1");
      zernio.state.comments.set("post1", [zernioComment("z-c1")]);
      await refused("comment_ids");
      await h.db.deliveryLog.updateMany({ data: { createdAt: new Date() } });
      grant();
      await refused("comment_ids");
    });

    it("goes on when the answered comments are gone on both sides", async () => {
      await answered("c1");
      expect(await toMeta()).toBe("switched");
      expect((await events("switched to Meta"))[0].payload).toMatchObject({ comments: "none" });
    });

    it("refuses when neither side can say", async () => {
      await answered("c1");
      zernio.state.fail = (c) => (c.path.startsWith("/inbox/comments/") ? 500 : undefined);
      await refused("comments_unclear");
    });

    it("ignores answers to messages and taps", async () => {
      await answered("dm:m1");
      await answered("reveal:fan");
      expect(await toMeta()).toBe("switched");
    });

    it("on the way back waits for a comment that Zernio may not list yet", async () => {
      await toMeta();
      meta.state.media.get("post1")!.comments = [metaComment("fresh")];
      const log = await answered("fresh", 2);
      expect(await toZernio()).toBe("comments_unclear");
      await h.db.deliveryLog.update({ where: { id: log.id }, data: { createdAt: new Date(Date.now() - HOUR) } });
      expect(await toZernio()).toBe("comment_ids");
      zernio.state.comments.set("post1", [zernioComment("fresh")]);
      expect(await toZernio()).toBe("switched");
    });
  });

  it("logs what the checks found, without tokens, names or messages", async () => {
    await h.db.deliveryLog.create({ data: {
      workspaceId: "ws", automationId: "auto", socialAccountId: "acc", commenterId: "fan", commenterName: "secretfan",
      commentId: "c1", commentText: "secret words", status: "SENT",
    } });
    meta.state.media.get("post1")!.comments = [metaComment("c1")];
    const line = vi.spyOn(console, "info").mockImplementation(() => {});
    expect(await toMeta()).toBe("switched");
    const logged = line.mock.calls.map((c) => c.join(" ")).find((c) => c.startsWith("[Switch]"))!;
    expect(logged).toBe(
      `[Switch] Account acc moved to Meta: ${JSON.stringify({
        zernioUserId: ZERNIO_ID, instagramId: META_ID, proof: "account ID", campaignPosts: 1, renumberedPosts: 0,
        comments: "same", personIds: "not compared",
      })}`
    );
    const stored = JSON.stringify(await h.db.operationalEvent.findMany());
    for (const secret of ["business-token", "secretfan", "secret words"]) {
      expect(stored).not.toContain(secret);
      expect(logged).not.toContain(secret);
    }
    expect((await look("ZERNIO")).busy).toEqual([]);
  });

  it("records why a switch was refused", async () => {
    noMetadata();
    await toMeta();
    expect((await events("not switched to Meta"))[0]).toMatchObject({ level: "WARNING", payload: { reason: "not_proven", zernioUserId: ZERNIO_ID } });
  });

  it("the migration fills in only IDs that are certainly Meta's", async () => {
    await h.db.socialAccount.createMany({ data: [
      { id: "direct", workspaceId: "ws", platformUserId: OTHER_ID, username: "a", accessToken: "" },
      { id: "threads", workspaceId: "ws", platform: "THREADS", platformUserId: OTHER_ID, username: "a", accessToken: "" },
    ] });
    const sql = readFileSync("prisma/migrations/20261231140000_instagram_ids/migration.sql", "utf8");
    await h.db.$executeRawUnsafe(/UPDATE[^;]+;/.exec(sql)![0]);
    const ids = Object.fromEntries((await h.db.socialAccount.findMany()).map((a) => [a.id, a.instagramId]));
    expect(ids).toEqual({ acc: null, direct: OTHER_ID, threads: null });
  });
});
