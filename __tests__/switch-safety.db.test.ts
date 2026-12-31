import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/app/generated/prisma/client";
import { loseOpenTransactions } from "./helpers/stop-process";
import { BASE, HOUR, switchApp } from "./helpers/switch-app";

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

import { GET as originalCallback } from "@/app/api/instagram/callback/route";
import { createOAuthState } from "@/lib/meta/oauth";

const url = process.env.TEST_DATABASE_URL;
const MINUTE = 60_000;

describe.skipIf(!url)("a switch that overlaps, fails or stops half way", () => {
  const {
    meta, zernio, look, toMeta, toZernio, account, schedule, runPostWorker, targetOf, runJobs,
    metaEvent, viaZernio, viaMeta, zernioEvent,
  } = switchApp(h, url);

  /** Let time pass, with the post worker and Zernio's own schedule running. */
  async function pass(minutes: number) {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    for (let i = 0; i < minutes; i++) {
      vi.setSystemTime(Date.now() + MINUTE);
      zernio.state.publishDue(Date.now());
      await runPostWorker();
    }
  }
  /** The process ends where `zernio.state.stop` told it to. */
  async function stopHere() {
    await vi.waitFor(() => expect(zernio.state.stopped).toBe(true), 5000);
    await loseOpenTransactions(h.db);
  }
  const inMinutes = (n: number) => new Date(Date.now() + n * MINUTE);
  /** Every post is out exactly once, whoever published it. */
  async function expectEachPublishedOnce(ids: string[]) {
    const targets = await Promise.all(ids.map(targetOf));
    expect(targets.map((t) => t.status)).toEqual(ids.map(() => "PUBLISHED"));
    const atZernio = [...zernio.state.posts.values()].filter((p) => p.status === "published");
    expect(atZernio.length + meta.state.published.length).toBe(ids.length);
    expect(zernio.state.scheduled()).toHaveLength(0);
  }

  describe("two logins at once", () => {
    it("keeps the Meta subscription, and tells both that the account was switched", async () => {
      await schedule("Waiting");
      await runPostWorker();
      meta.state.codes.set("code2", "business-token");
      let release = () => {};
      zernio.state.hold = new Promise<void>((resolve) => { release = resolve; });
      const first = toMeta(true);
      await vi.waitFor(() => expect(zernio.state.calls.some((c) => c.method === "PUT")).toBe(true), 5000);
      const second = toMeta(true, { code: "code2" });
      await vi.waitFor(() => expect(meta.state.of("GET", /comments/).length).toBeGreaterThan(1), 5000);
      await new Promise((resolve) => setTimeout(resolve, 200));
      release();
      expect([await first, await second]).toEqual(["switched", "switched"]);
      expect(await account()).toMatchObject({ provider: "META", webhookSubscribed: true });
      expect(meta.state.subscriptions.has("ig1")).toBe(true);
      expect(zernio.state.scheduled()).toHaveLength(0);
    });

    it("does the same without posts", async () => {
      meta.state.codes.set("code2", "business-token");
      expect(await Promise.all([toMeta(), toMeta(false, { code: "code2" })])).toEqual(["switched", "switched"]);
      expect((await account()).provider).toBe("META");
      expect(meta.state.subscriptions.has("ig1")).toBe(true);
    });

    it.each([
      ["was cancelled", { error: "access_denied" }],
      ["used an old code", { code: "used" }],
    ])("does not say 'not switched' when a late login %s", async (_name, params) => {
      expect(await toMeta()).toBe("switched");
      await h.db.socialAccount.update({ where: { id: "acc" }, data: { provider: "ZERNIO" } });
      const { data } = await (await import("@/app/api/instagram/switch/route")).POST(new Request(`${BASE}/api/instagram/switch`, {
        method: "POST", headers: { "content-type": "application/json", origin: BASE },
        body: JSON.stringify({ socialAccountId: "acc", to: "META" }),
      })).then((r) => r.json());
      await h.db.socialAccount.update({ where: { id: "acc" }, data: { provider: "META" } });
      const { GET } = await import("@/app/api/instagram/unified/callback/route");
      const query = new URLSearchParams({ state: new URL(data.authUrl).searchParams.get("state")!, ...params });
      const location = (await GET(new NextRequest(`${BASE}/api/instagram/unified/callback?${query}`))).headers.get("location")!;
      expect(new URL(location).searchParams.get("instagram")).toBe("switched");
    });

    it("answers two clicks on the way back the same", async () => {
      await toMeta();
      expect(await Promise.all([toZernio(), toZernio()])).toEqual(["switched", "switched"]);
      expect((await account()).provider).toBe("ZERNIO");
    });
  });

  describe("posts, when Zernio does not answer", () => {
    it("still publishes a post once whose removal was confirmed only at Zernio", async () => {
      const id = await schedule("Lost", new Date(Date.now() + HOUR));
      await runPostWorker();
      let down = false;
      zernio.state.lose = (c) => { if (c.method === "PUT") { down = true; return true; } return false; };
      zernio.state.fail = (c) => (down && c.path.startsWith("/posts/") ? 429 : undefined);
      expect(await toMeta(true)).toBe("zernio_schedule");
      // The outage lasts until after the post was due.
      await pass(70);
      expect((await targetOf(id)).status).toBe("PUBLISHING");
      zernio.state.lose = () => false;
      zernio.state.fail = () => undefined;
      await pass(30);
      await expectEachPublishedOnce([id]);
    });

    it("hands the post over as a new one when Zernio will not schedule the draft again", async () => {
      const ids = [await schedule("A", inMinutes(20)), await schedule("B", inMinutes(25))];
      await runPostWorker();
      const second = (await targetOf(ids[1])).providerPostId;
      zernio.state.fail = (c) =>
        c.body.isDraft === false ? 400 : c.method === "PUT" && c.path.endsWith(second!) ? 500 : undefined;
      expect(await toMeta(true)).toBe("zernio_schedule");
      zernio.state.fail = (c) => (c.body.isDraft === false ? 400 : undefined);
      await pass(35);
      await expectEachPublishedOnce(ids);
      expect(zernio.state.posts.size).toBe(3);
    });

    it("does not put back a post that someone published at Zernio meanwhile", async () => {
      const id = await schedule("A", inMinutes(20));
      await runPostWorker();
      zernio.state.stop = (c) => (c.method === "PUT" ? "after" : undefined);
      void toMeta(true);
      await stopHere();
      zernio.state.stop = () => undefined;
      [...zernio.state.posts.values()][0].status = "scheduled";
      zernio.state.publishDue(Date.now() + HOUR);
      await pass(30);
      await expectEachPublishedOnce([id]);
    });

    it("lets the owner cancel a post that is still being put back", async () => {
      const id = await schedule("A", inMinutes(30));
      await runPostWorker();
      zernio.state.stop = (c) => (c.method === "PUT" ? "after" : undefined);
      void toMeta(true);
      await stopHere();
      zernio.state.stop = () => undefined;
      const { actOnPost } = await import("@/lib/posts/mutate");
      await actOnPost({ workspaceId: "ws", userId: "owner" }, id, { action: "cancel", revision: 1 });
      await pass(45);
      expect(zernio.state.scheduled()).toHaveLength(0);
      expect((await targetOf(id)).status).toBe("CANCELLED");
      expect([...zernio.state.posts.values()].map((p) => p.status)).toEqual(["draft"]);
    });
  });

  describe("the process stops on the way to Meta", () => {
    const at = (method: string, n: number, when: "before" | "after") => {
      let seen = 0;
      return (c: { method: string; path: string }) =>
        c.path.startsWith("/posts/") && c.method === method && seen++ === n ? when : undefined;
    };
    it.each([
      ["after saving which posts will move, before the first request", at("GET", 0, "before")],
      ["before Zernio gets the first removal", at("PUT", 0, "before")],
      ["after Zernio removed the first post", at("PUT", 0, "after")],
      ["between two posts", at("GET", 1, "before")],
      ["after all posts were removed, before the switch is saved", at("PUT", 1, "after")],
    ])("%s: Zernio stays in charge and each post goes out once", async (_name, stop) => {
      const ids = [await schedule("A", inMinutes(30)), await schedule("B", inMinutes(35))];
      await runPostWorker();
      zernio.state.stop = stop;
      void toMeta(true);
      await stopHere();
      zernio.state.stop = () => undefined;

      expect(await account()).toMatchObject({ provider: "ZERNIO", metaLogin: null });
      expect(await h.db.scheduledPostTarget.count({ where: { switchStartedAt: { not: null } } })).toBe(2);
      // Another switch has to wait until it is known where these posts are.
      expect((await look()).busy).toHaveLength(2);
      await pass(8);
      expect(zernio.state.scheduled()).toHaveLength(2);
      await pass(6);
      expect(await h.db.scheduledPostTarget.count({ where: { switchStartedAt: { not: null } } })).toBe(0);
      expect((await look()).busy).toHaveLength(0);
      await pass(25);
      await expectEachPublishedOnce(ids);
      expect(zernio.state.posts.size).toBe(2);
    });

    it("takes no further post off once its database connection is gone", async () => {
      const ids = [await schedule("A", inMinutes(30)), await schedule("B", inMinutes(35))];
      await runPostWorker();
      let release = () => {};
      zernio.state.hold = new Promise<void>((resolve) => { release = resolve; });
      const removals = () => zernio.state.calls.filter((c) => c.body.isDraft === true);
      const switching = toMeta(true);
      await vi.waitFor(() => expect(removals()).toHaveLength(1), 5000);
      await loseOpenTransactions(h.db);
      release();
      expect(await switching).toBe("zernio_schedule");
      expect(removals()).toHaveLength(1);
      expect(zernio.state.scheduled()).toHaveLength(2);
      await pass(50);
      await expectEachPublishedOnce(ids);
    });

    it.each(["before", "after"] as const)("while putting a post back (%s Zernio got it)", async (when) => {
      const ids = [await schedule("A", inMinutes(20)), await schedule("B", inMinutes(25))];
      await runPostWorker();
      const second = (await targetOf(ids[1])).providerPostId;
      zernio.state.fail = (c) => (c.body.isDraft === true && c.path.endsWith(second!) ? 500 : undefined);
      zernio.state.stop = (c) => (c.body.isDraft === false ? when : undefined);
      void toMeta(true);
      await vi.waitFor(() => expect(zernio.state.calls.some((c) => c.body.isDraft === false)).toBe(true), 5000);
      zernio.state.stop = () => undefined;
      zernio.state.fail = () => undefined;
      await pass(35);
      await expectEachPublishedOnce(ids);
    });

    it("right after the switch was saved: Meta is in charge and publishes each post once", async () => {
      const ids = [await schedule("A", inMinutes(20)), await schedule("B", inMinutes(25))];
      await runPostWorker();
      const redis = h.redis as { del: unknown; hset: unknown; hdel: unknown };
      const never = () => new Promise(() => {});
      Object.assign(redis, { del: never, hset: never, hdel: never });
      void toMeta(true);
      await vi.waitFor(async () => expect((await account()).provider).toBe("META"), 5000);
      expect(meta.state.subscriptions.has("ig1")).toBe(true);
      await pass(35);
      await expectEachPublishedOnce(ids);
      expect(meta.state.published).toHaveLength(2);
    });
  });

  describe("on the way back to Zernio", () => {
    /** A was moved from Zernio before and has a draft there; B was written at Meta. */
    async function onMeta() {
      const a = await schedule("A", inMinutes(20));
      await runPostWorker();
      expect(await toMeta(true)).toBe("switched");
      const b = await schedule("B", inMinutes(25));
      return [a, b];
    }

    it("schedules the draft Zernio still has, instead of creating the post again", async () => {
      const ids = await onMeta();
      expect(await toZernio()).toBe("switched");
      await runPostWorker();
      expect(zernio.state.scheduled().map((p) => p.content).sort()).toEqual(["A", "B"]);
      expect(zernio.state.posts.size).toBe(2);
      await pass(35);
      await expectEachPublishedOnce(ids);
    });

    it("can be repeated", async () => {
      const ids = await onMeta();
      expect(await toZernio()).toBe("switched");
      await pass(8);
      const token = meta.state.tokens.get("business-token")!;
      meta.state.codes.set("code", "business-token");
      expect(token).toBeDefined();
      expect(await toMeta(true)).toBe("switched");
      expect(zernio.state.scheduled()).toHaveLength(0);
      await pass(30);
      await expectEachPublishedOnce(ids);
      expect(meta.state.published).toHaveLength(2);
    });

    it("does not publish a post again that was published from Zernio's draft", async () => {
      const [a] = await onMeta();
      const draft = zernio.state.posts.get((await targetOf(a)).zernioDraftId!)!;
      draft.status = "scheduled";
      zernio.state.publishDue(Date.now() + HOUR);
      expect(await toZernio()).toBe("switched");
      await pass(5);
      expect(await targetOf(a)).toMatchObject({ status: "PUBLISHED", nativePostId: `native-${draft._id}` });
      expect([...zernio.state.posts.values()].filter((p) => p.content === "A")).toHaveLength(1);
    });

    it.each<[string, () => void]>([
      ["the draft was deleted at Zernio", () => zernio.state.posts.clear()],
      ["the account was connected at Zernio anew", () => { zernio.state.accounts[0]._id = "z2"; }],
    ])("creates the post again when %s", async (_name, arrange) => {
      const ids = await onMeta();
      arrange();
      expect(await toZernio()).toBe("switched");
      await pass(35);
      await expectEachPublishedOnce(ids);
    });

    it("stops before the switch is saved: Meta stays in charge", async () => {
      const ids = await onMeta();
      zernio.state.stop = (c) => (c.path === "/webhooks/settings" ? "before" : undefined);
      void toZernio();
      await vi.waitFor(() => expect(zernio.state.calls.some((c) => c.path === "/webhooks/settings")).toBe(true), 5000);
      expect((await account()).provider).toBe("META");
      await pass(35);
      await expectEachPublishedOnce(ids);
      expect(meta.state.published).toHaveLength(2);
    });

    it.each<[string, (c: { method: string; body: Record<string, unknown>; path: string }) => "before" | "after" | undefined]>([
      ["before Zernio schedules the draft", (c) => (c.body.isDraft === false ? "before" : undefined)],
      ["after Zernio scheduled the draft", (c) => (c.body.isDraft === false ? "after" : undefined)],
      ["before Zernio gets the new post", (c) => (c.method === "POST" && c.path === "/posts" ? "before" : undefined)],
      ["after Zernio got the new post", (c) => (c.method === "POST" && c.path === "/posts" ? "after" : undefined)],
    ])("the worker stops %s: each post goes out once", async (_name, stop) => {
      const ids = await onMeta();
      expect(await toZernio()).toBe("switched");
      zernio.state.stop = stop;
      const targets = await h.db.scheduledPostTarget.findMany({ include: { post: true } });
      const { processPostJob } = await import("@/lib/posts/worker");
      const before = zernio.state.calls.length;
      for (const t of targets)
        void processPostJob("publish", { targetId: t.id, postId: t.postId, revision: t.post.revision });
      await vi.waitFor(() => expect(zernio.state.calls.slice(before).some((c) => stop(c))).toBe(true), 5000);
      await new Promise((resolve) => setTimeout(resolve, 100));
      zernio.state.stop = () => undefined;
      await pass(35);
      await expectEachPublishedOnce(ids);
    });

    it("keeps trying while Zernio is down, a little past the posts' time", async () => {
      const ids = await onMeta();
      expect(await toZernio()).toBe("switched");
      zernio.state.fail = (c) => (c.path.startsWith("/posts") ? 500 : undefined);
      await pass(30);
      expect(meta.state.published).toHaveLength(0);
      zernio.state.fail = () => undefined;
      await pass(25);
      await expectEachPublishedOnce(ids);
    });
  });

  describe("one answer per message", () => {
    const tapMeta = (mid: string, when: Date, sender: string) =>
      metaEvent({ messaging: [{ timestamp: when.getTime(), sender: { id: sender }, postback: { mid, payload: "reveal:auto:open" } }] });
    /** Fans that both inboxes list, by the ID each side uses. */
    function inboxes(ids: Record<string, [zernio: string, meta: string]>) {
      const original = zernio.fetch;
      vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
        const target = new URL(String(input));
        if (target.hostname === "zernio.com" && target.pathname.endsWith("/inbox/conversations"))
          return Response.json({ data: Object.entries(ids).map(([name, [id]]) => ({
            id: `z-${name}`, participantId: id, participantUsername: name, updatedTime: "", lastMessage: "",
          })) });
        if (target.pathname.endsWith("/ig1/conversations") && target.searchParams.get("fields")?.includes("participants"))
          return Response.json({ data: Object.entries(ids).map(([name, [, id]]) => ({
            id: `m-${name}`, participants: { data: [{ id: "ig1" }, { id, username: name }] },
          })) });
        return target.hostname === "zernio.com" ? original(input, init) : meta.fetch(input, init);
      });
    }

    it("connecting again through the original login removes the Unified subscription", async () => {
      expect(await toMeta()).toBe("switched");
      const { original, reconnect } = originalLogin();
      await reconnect();
      expect((await account()).metaLogin).toBe("INSTAGRAM");
      expect(meta.state.subscriptions.has("ig1")).toBe(false);
      expect(original.filter((c) => c.startsWith("POST") && c.endsWith("subscribed_apps"))).toHaveLength(1);
    });

    it("answers one DM once when both Meta logins still report it", async () => {
      expect(await toMeta()).toBe("switched");
      const { reconnect } = originalLogin();
      meta.state.fail = (c) => (c.method === "DELETE" ? { code: 1, status: 500 } : undefined);
      await reconnect();
      expect(meta.state.subscriptions.has("ig1")).toBe(true);
      const when = new Date();
      await viaMeta.message("mid-instagram-login", when);
      await viaMeta.message("mid-unified-login", when);
      await runJobs();
      expect(meta.state.messages).toHaveLength(1);
      // The same words a little later are a new message.
      await viaMeta.message("mid-later", new Date(when.getTime() + 5_000));
      await runJobs();
      expect(meta.state.messages).toHaveLength(2);
    });

    function originalLogin() {
      vi.stubEnv("INSTAGRAM_APP_ID", "ig-app");
      vi.stubEnv("INSTAGRAM_APP_SECRET", "ig-secret");
      const original: string[] = [];
      vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
        const target = new URL(String(input));
        if (target.hostname === "zernio.com") return zernio.fetch(input, init);
        if (target.hostname === "graph.facebook.com") return meta.fetch(input, init);
        original.push(`${init?.method ?? "GET"} ${target.hostname}${target.pathname}`);
        if (target.pathname.endsWith("/oauth/access_token"))
          return Response.json({ access_token: "short", user_id: 1, permissions: "instagram_business_basic,instagram_business_content_publish" });
        if (target.pathname.endsWith("access_token")) return Response.json({ access_token: "long", expires_in: 5_000_000 });
        if (target.pathname.endsWith("/me")) return Response.json({ id: "scoped", user_id: "ig1", username: "shop", name: "Shop" });
        if (target.pathname.endsWith("/messages")) {
          meta.state.messages.push({ from: "ig1", recipient: null, message: init?.body });
          return Response.json({ recipient_id: "fan", message_id: "x" });
        }
        return Response.json({ success: true });
      });
      const reconnect = () =>
        originalCallback(new NextRequest(`${BASE}/api/instagram/callback?${new URLSearchParams({ code: "c", state: createOAuthState("ws") })}`));
      return { original, reconnect };
    }

    it("goes through again when Meta delivers the same message once more", async () => {
      expect(await toMeta()).toBe("switched");
      const when = new Date(Date.now() + MINUTE);
      await viaMeta.message("mid-1", when);
      h.jobs.clear(); // As if queueing it had failed.
      await viaMeta.message("mid-1", when);
      expect(h.jobs.size).toBe(1);
    });

    it("answers a DM that Meta reported just before the switch and Zernio just after", async () => {
      const when = new Date();
      await viaMeta.message("meta-mid", when);
      expect(await toMeta()).toBe("switched");
      await viaZernio.message("zernio-mid", when);
      await runJobs();
      expect(meta.state.messages).toHaveLength(1);
    });

    it("the same on the way back", async () => {
      await toMeta();
      const when = new Date();
      await viaZernio.message("zernio-mid", when);
      h.jobs.clear();
      await h.db.socialAccount.update({ where: { id: "acc" }, data: { providerChangedAt: null } });
      expect(await toZernio()).toBe("switched");
      await viaMeta.message("meta-mid", when);
      await runJobs();
      expect(zernio.state.sends).toHaveLength(1);
    });

    it.each([["Zernio first", true], ["Meta first", false]])("answers it once if both report it after the switch (%s)", async (_name, zernioFirst) => {
      const when = new Date();
      expect(await toMeta()).toBe("switched");
      const reports = [() => viaZernio.message("zernio-mid", when), () => viaMeta.message("meta-mid", when)];
      for (const report of zernioFirst ? reports : reports.reverse()) await report();
      await runJobs();
      expect(meta.state.messages).toHaveLength(1);
      // Both used the same ID for the person, so that is known from now on.
      expect((await account()).personIdsMatch).toBe(true);
    });

    it("ignores an old message that Zernio delivers long after the switch", async () => {
      const when = new Date();
      expect(await toMeta()).toBe("switched");
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 11 * MINUTE });
      await viaZernio.message("zernio-mid", when);
      expect(h.jobs.size).toBe(0);
    });

    it.each([["Zernio first", true], ["Meta first", false]])("answers one tap once when the person's IDs differ and nobody knows yet (%s)", async (_name, zernioFirst) => {
      expect(await toMeta()).toBe("switched");
      const when = new Date();
      const reports = [() => viaZernio.tap("zernio-tap", when), () => tapMeta("meta-tap", when, "fan-other-id")];
      for (const report of zernioFirst ? reports : reports.reverse()) await report();
      await runJobs();
      expect(meta.state.messages).toHaveLength(1);
      expect((await account()).personIdsMatch).toBe(null);
    });

    it("answers one DM once when the IDs differ and it was sent during the switch", async () => {
      const when = new Date();
      await viaZernio.message("zernio-mid", when);
      expect(await toMeta()).toBe("switched");
      await metaEvent({ messaging: [{ timestamp: when.getTime(), sender: { id: "fan-other-id" }, message: { mid: "meta-mid", text: "guide" } }] });
      await runJobs();
      expect(meta.state.messages).toHaveLength(1);
    });

    it("finds out at the switch that the IDs are the same, and then tells people apart", async () => {
      inboxes({ ann: ["1", "1"], bob: ["2", "2"] });
      expect(await toMeta()).toBe("switched");
      expect((await account()).personIdsMatch).toBe(true);
      const when = new Date();
      await zernioEvent({ event: "message.received", conversation: { id: "c1", participantId: "1" }, metadata: { postbackPayload: "reveal:auto:open" },
        message: { platformMessageId: "t1", direction: "incoming", text: "x", sentAt: when.toISOString(), sender: { id: "1" } } });
      await tapMeta("t2", when, "2");
      await runJobs();
      expect(meta.state.messages).toHaveLength(2);
    });

    it("finds out at the switch that the IDs differ, records it, and leaves Zernio's reports alone", async () => {
      inboxes({ ann: ["1", "91"], bob: ["2", "92"] });
      expect(await toMeta()).toBe("switched");
      expect((await account()).personIdsMatch).toBe(false);
      expect(await h.db.operationalEvent.findFirst({ where: { message: "Instagram account switched to Meta" } }))
        .toMatchObject({ payload: { personIds: "different" } });
      const when = new Date();
      await viaZernio.tap("zernio-tap", when);
      await tapMeta("meta-tap", when, "91");
      await runJobs();
      expect(meta.state.messages).toHaveLength(1);
    });

    it("does not conclude anything from one name that differs", async () => {
      inboxes({ ann: ["1", "91"] });
      expect(await toMeta()).toBe("switched");
      expect((await account()).personIdsMatch).toBe(null);
    });
  });
});
