import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/app/generated/prisma/client";
import { loseOpenTransactions } from "./helpers/stop-process";
import { HOUR, switchApp } from "./helpers/switch-app";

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

const url = process.env.TEST_DATABASE_URL;
const MINUTE = 60_000;
const ctx = { workspaceId: "ws", userId: "owner" };

/** What a switch leaves behind when Zernio was slow, down or refused, and what the owner can do then. */
describe.skipIf(!url)("posts that a switch held up", () => {
  const { meta, zernio, look, toMeta, toZernio, schedule, runPostWorker, targetOf } = switchApp(h, url);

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
  const act = async (id: string, action: string) => {
    const { actOnPost } = await import("@/lib/posts/mutate");
    const target = await targetOf(id);
    const post = await h.db.scheduledPost.findUniqueOrThrow({ where: { id } });
    return actOnPost(ctx, id, { action, revision: post.revision, targetId: target.id }).then(
      () => "ok",
      (error: Error) => error.message,
    );
  };
  const editable = async (id: string) => {
    const { canEditPost } = await import("@/lib/posts/editable");
    const post = await h.db.scheduledPost.findUniqueOrThrow({ where: { id }, include: { targets: true } });
    return canEditPost(post.targets, post.scheduledAt);
  };
  const reschedule = async (id: string, caption: string, at: Date) => {
    const { savePost } = await import("@/lib/posts/mutate");
    const { revision } = await h.db.scheduledPost.findUniqueOrThrow({ where: { id } });
    return savePost(ctx, {
      idempotencyKey: crypto.randomUUID(), revision, intent: "schedule", caption, timezone: "UTC",
      scheduledAt: at.toISOString(), media: [{ url: "https://cdn.example.com/a", mimeType: "image/jpeg" }],
      targets: [{ socialAccountId: "acc" }],
    }, id);
  };
  const marks = () => h.db.scheduledPostTarget.count({ where: { switchStartedAt: { not: null } } });
  const published = () => [...zernio.state.posts.values()].filter((p) => p.status === "published");
  const creates = () => zernio.state.calls.filter((c) => c.method === "POST" && c.path === "/posts").length;
  const restores = () => zernio.state.calls.filter((c) => c.body.isDraft === false).length;
  /** The switch takes the post off Zernio's schedule, then Zernio is down. */
  async function removedThenDown() {
    let down = false;
    zernio.state.lose = (c) => c.body.isDraft === true && (down = true);
    zernio.state.fail = () => (down ? 503 : undefined);
    expect(await toMeta(true)).toBe("zernio_schedule");
    zernio.state.lose = () => false;
  }

  describe("Zernio refuses to schedule the draft again", () => {
    it.each([400, 404, 409, 422])("because an earlier request already published it (%i): it goes out once, also after a day", async (status) => {
      const id = await schedule("A", inMinutes(18));
      await runPostWorker();
      await removedThenDown();
      await pass(20);
      let n = 0;
      zernio.state.fail = (c) => {
        if (c.body.isDraft !== false) return undefined;
        if (++n === 1) return 504; // Zernio is still working on it.
        [...zernio.state.posts.values()][0].status = "publishing";
        return status;
      };
      await pass(40);
      await expectEachPublishedOnce([id]);
      // Zernio's duplicate check would not stop a second copy after this.
      vi.setSystemTime(Date.now() + 25 * HOUR);
      await pass(30);
      await expectEachPublishedOnce([id]);
      expect(creates()).toBe(1);
      expect(await marks()).toBe(0);
    }, 30_000);

    it("while an earlier request may still land: it waits before it creates a new post", async () => {
      const id = await schedule("A", inMinutes(30));
      await runPostWorker();
      await removedThenDown();
      let n = 0;
      zernio.state.fail = (c) => (c.body.isDraft === false ? (++n === 1 ? 504 : 409) : undefined);
      await pass(4);
      expect(n).toBeGreaterThan(1);
      expect(creates()).toBe(1);
      // The first request lands only now.
      const draft = [...zernio.state.posts.values()][0];
      Object.assign(draft, { status: "scheduled", scheduledFor: (await h.db.scheduledPost.findUniqueOrThrow({ where: { id } })).scheduledAt!.toISOString() });
      await pass(45);
      expect(creates()).toBe(1);
      await expectEachPublishedOnce([id]);
    }, 30_000);

    it("and it certainly is still a draft: a new post takes its place", async () => {
      const id = await schedule("A", inMinutes(30));
      await runPostWorker();
      await removedThenDown();
      zernio.state.fail = (c) => (c.body.isDraft === false ? 422 : undefined);
      await pass(45);
      expect(creates()).toBe(2);
      await expectEachPublishedOnce([id]);
    });

    it("and then cannot be read: nothing is created until it can", async () => {
      const id = await schedule("A", inMinutes(40));
      await runPostWorker();
      await removedThenDown();
      let refused = false;
      zernio.state.fail = (c) => {
        if (c.body.isDraft === false) { refused = true; return 409; }
        return refused ? 503 : undefined;
      };
      await pass(15);
      expect(restores()).toBe(1);
      expect(creates()).toBe(1);
      expect((await targetOf(id)).lastError).toMatch(/Zernio is not answering/);
      zernio.state.fail = () => undefined;
      await pass(45);
      await expectEachPublishedOnce([id]);
      expect((await targetOf(id)).lastError).toBeNull();
    });

    it("after it was scheduled again and then deleted at Zernio: it is not sent a second time", async () => {
      const id = await schedule("A", inMinutes(20));
      await runPostWorker();
      expect(await toMeta(true)).toBe("switched");
      expect(await toZernio()).toBe("switched");
      await runPostWorker();
      expect(restores()).toBe(1);
      zernio.state.posts.clear(); // Published early by hand and deleted, for all OpenReply knows.
      await pass(60);
      expect(creates()).toBe(1);
      expect((await targetOf(id)).status).not.toBe("PUBLISHED");
    });
  });

  describe("two posts with the same content", () => {
    it("the second is refused for good, says why, and does not block switching", async () => {
      expect(await toMeta()).toBe("switched");
      const a = await schedule("Same", inMinutes(30));
      const b = await schedule("Same", inMinutes(60));
      expect(await toZernio()).toBe("switched");
      await pass(5);
      const refused = (await targetOf(a)).status === "FAILED" ? a : b;
      const other = refused === a ? b : a;
      expect(await targetOf(refused)).toMatchObject({
        status: "FAILED", lastErrorCode: "DUPLICATE_CONTENT", nextAttemptAt: null, switchStartedAt: null,
        lastError: expect.stringMatching(/same text and media/),
      });
      expect((await look("META")).busy).toHaveLength(0);
      const before = creates();
      await pass(300);
      expect(creates()).toBe(before);
      await expectEachPublishedOnce([other]);

      // Different words are accepted.
      expect(await editable(refused)).toBe(true);
      await reschedule(refused, "Other words", inMinutes(20));
      await pass(30);
      expect(published()).toHaveLength(2);
      expect((await targetOf(refused)).status).toBe("PUBLISHED");
    }, 60_000);

    it.each(["idempotency_conflict", "account_parked", undefined])("another 409 is not mistaken for it (%s)", async (code) => {
      expect(await toMeta()).toBe("switched");
      const id = await schedule("A", inMinutes(30));
      expect(await toZernio()).toBe("switched");
      let answers = 0;
      const before = globalThis.fetch;
      vi.stubGlobal("fetch", (input: string | URL | Request, init: RequestInit = {}) =>
        String(input).endsWith("/api/v1/posts") && init.method === "POST" && answers++ < 3
          ? Promise.resolve(Response.json({ error: "Conflict", code }, { status: 409 }))
          : before(input, init));
      await pass(35);
      expect(answers).toBeGreaterThan(3);
      await expectEachPublishedOnce([id]);
    });

    it("a post that Zernio already has under the same operation is kept, not refused", async () => {
      expect(await toMeta()).toBe("switched");
      const id = await schedule("A", inMinutes(30));
      expect(await toZernio()).toBe("switched");
      zernio.state.lose = (c) => c.method === "POST" && c.path === "/posts";
      // Zernio's list does not show the post yet, and its key was forgotten.
      let hidden = true;
      const before = globalThis.fetch;
      vi.stubGlobal("fetch", (input: string | URL | Request, init: RequestInit = {}) =>
        hidden && String(input).includes("externalId=")
          ? Promise.resolve(Response.json({ posts: [] }))
          : before(input, init));
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
      await runPostWorker();
      zernio.state.lose = () => false;
      zernio.state.keys.clear();
      vi.setSystemTime(Date.now() + MINUTE);
      await runPostWorker();
      expect((await targetOf(id)).status).toBe("RETRY_PENDING");
      hidden = false;
      await pass(35);
      await expectEachPublishedOnce([id]);
      expect(zernio.state.posts.size).toBe(1);
    });
  });

  describe("a post is held up past its time", () => {
    it("is not sent hours late: it waits for the owner, who can cancel it", async () => {
      const id = await schedule("Sale ends today", inMinutes(30));
      await runPostWorker();
      await removedThenDown();
      await pass(400);
      // Nobody can know whether it is out while Zernio is down.
      expect(await act(id, "cancel")).toMatch(/Zernio is not answering/);
      expect(await marks()).toBe(1);
      zernio.state.fail = () => undefined;
      expect(await act(id, "cancel")).toBe("ok");
      await pass(60);
      expect(await targetOf(id)).toMatchObject({ status: "CANCELLED", switchStartedAt: null });
      expect(published()).toHaveLength(0);
    }, 60_000);

    it.each<[string, (id: string) => Promise<unknown>, number]>([
      ["does nothing", async () => {}, 0],
      ["sends it anyway", async (id) => expect(await act(id, "retry-publication")).toBe("ok"), 1],
      ["chooses a new time", (id) => reschedule(id, "Sale ends tomorrow", new Date(Date.now() + HOUR)), 1],
      ["cancels it", async (id) => expect(await act(id, "cancel")).toBe("ok"), 0],
    ])("Zernio is back and the owner %s", async (_name, decide, times) => {
      const id = await schedule("Sale ends today", inMinutes(30));
      await runPostWorker();
      await removedThenDown();
      await pass(180);
      zernio.state.fail = () => undefined;
      await pass(20);
      expect(await targetOf(id)).toMatchObject({
        status: "FAILED", lastErrorCode: "HELD_UP", switchStartedAt: null, nextAttemptAt: null,
        lastError: expect.stringMatching(/more than 30 minutes late/),
      });
      expect(published()).toHaveLength(0);
      expect(await editable(id)).toBe(true);
      expect((await look("META")).busy).toHaveLength(0);
      await decide(id);
      await pass(90);
      expect(published()).toHaveLength(times);
      expect(zernio.state.scheduled()).toHaveLength(0);
    }, 60_000);

    it("a little late is still sent without asking", async () => {
      const id = await schedule("A", inMinutes(12));
      await runPostWorker();
      await removedThenDown();
      await pass(25);
      zernio.state.fail = () => undefined;
      await pass(20);
      await expectEachPublishedOnce([id]);
    });

    it("on the way back to Zernio, never sent: it can be cancelled while Zernio is down", async () => {
      expect(await toMeta()).toBe("switched");
      const id = await schedule("A", inMinutes(30));
      expect(await toZernio()).toBe("switched");
      zernio.state.fail = () => 503;
      await pass(120);
      expect(creates()).toBe(0);
      expect(await act(id, "cancel")).toBe("ok");
      zernio.state.fail = () => undefined;
      await pass(30);
      expect(creates()).toBe(0);
      expect(await marks()).toBe(0);
    }, 30_000);

    it.each([["got it", true], ["never got it", false]])("on the way back to Zernio, unanswered, and Zernio %s", async (_name, got) => {
      expect(await toMeta()).toBe("switched");
      const id = await schedule("A", inMinutes(30));
      expect(await toZernio()).toBe("switched");
      let down = false;
      const isCreate = (c: { method: string; path: string }) => c.method === "POST" && c.path === "/posts";
      zernio.state.lose = (c) => got && isCreate(c) && (down = true);
      zernio.state.fail = (c) => (down || (!got && isCreate(c) && (down = true)) ? 503 : undefined);
      await pass(180);
      expect((await targetOf(id)).status).toBe("PUBLICATION_UNKNOWN");
      zernio.state.fail = () => undefined;
      zernio.state.lose = () => false;
      await pass(25);
      expect(await marks()).toBe(0);
      if (got) return expectEachPublishedOnce([id]);
      expect(await targetOf(id)).toMatchObject({ status: "FAILED", lastErrorCode: "HELD_UP" });
      expect(zernio.state.posts.size).toBe(0);
    }, 30_000);

    it("a request sent just before the limit still counts when it lands minutes later", async () => {
      expect(await toMeta()).toBe("switched");
      const id = await schedule("A", inMinutes(30));
      expect(await toZernio()).toBe("switched");
      zernio.state.fail = () => 503;
      await pass(58);
      zernio.state.fail = () => undefined;
      zernio.state.delay = (c) => (c.method === "POST" && c.path === "/posts" ? 4 * MINUTE : 0);
      await h.db.scheduledPostTarget.updateMany({ data: { nextAttemptAt: new Date(), attempts: 0 } });
      await runPostWorker();
      expect(zernio.state.delayed).toHaveLength(1);
      await pass(30);
      await expectEachPublishedOnce([id]);
      expect(zernio.state.posts.size).toBe(1);
    });
  });

  describe("cancelling and editing during recovery", () => {
    it("leaves no mark, so the check before a rollback reaches 0", async () => {
      const id = await schedule("A", inMinutes(30));
      await runPostWorker();
      zernio.state.stop = (c) => (c.method === "PUT" ? "after" : undefined);
      void toMeta(true);
      await stopHere();
      zernio.state.stop = () => undefined;
      expect(await marks()).toBe(1);
      expect(await act(id, "cancel")).toBe("ok");
      expect(await marks()).toBe(0);
      await pass(30);
      expect(await marks()).toBe(0);
      expect(published()).toHaveLength(0);
    });

    it("waits while a request to schedule it again may still land", async () => {
      const id = await schedule("A", inMinutes(40));
      await runPostWorker();
      await removedThenDown();
      zernio.state.fail = (c) => (c.body.isDraft === false ? 504 : undefined);
      await pass(1);
      expect(restores()).toBe(1);
      expect(await act(id, "cancel")).toMatch(/Try again in a few minutes/);
      [...zernio.state.posts.values()][0].status = "scheduled";
      zernio.state.fail = () => undefined;
      await pass(8);
      expect(await act(id, "cancel")).toBe("ok");
      await pass(60);
      expect(published()).toHaveLength(0);
    });

    it("two recoveries at once put a post back once, and an edit during recovery is kept", async () => {
      const ids = [await schedule("A", inMinutes(30)), await schedule("B", inMinutes(35))];
      await runPostWorker();
      zernio.state.stop = (c) => (c.body.isDraft === true ? "after" : undefined);
      void toMeta(true);
      await stopHere();
      zernio.state.stop = () => undefined;
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 7 * MINUTE });
      await Promise.all([runPostWorker(), runPostWorker(), runPostWorker()].map((p) => p.catch(() => {})));
      expect(restores()).toBe(1);
      await reschedule(ids[0], "A2", inMinutes(40));
      await pass(70);
      await expectEachPublishedOnce(ids);
    }, 30_000);

    it("a deleted draft never takes the ID of a newer post, whichever is handed over first", async () => {
      const a = await schedule("A", inMinutes(20));
      await runPostWorker();
      expect(await toMeta(true)).toBe("switched");
      const b = await schedule("B", inMinutes(25));
      zernio.state.posts.clear();
      expect(await toZernio()).toBe("switched");
      const { processPostJob } = await import("@/lib/posts/worker");
      await processPostJob("publish", { targetId: (await targetOf(b)).id, postId: b, revision: 1 });
      await pass(35);
      await expectEachPublishedOnce([a, b]);
    });
  });
});
