/** The comment sweep against a stand-in for Zernio that enforces its limit. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeRedis } from "./helpers/fake-redis";
import { fakeZernio } from "./helpers/fake-zernio";

const { db, queueAdd, redis } = vi.hoisted(() => ({
  db: {
    $queryRaw: vi.fn(),
    automation: { findMany: vi.fn() },
    deliveryLog: { findMany: vi.fn() },
    operationalEvent: { create: vi.fn() },
    zernioConnection: { findUnique: vi.fn() },
  },
  queueAdd: vi.fn(),
  redis: { current: undefined as unknown as ReturnType<typeof fakeRedis> },
}));
vi.mock("@/lib/db/client", () => ({ prisma: db }));
vi.mock("@/lib/meta/oauth", () => ({ decryptToken: (value: string) => value }));
vi.mock("@/lib/queue/client", () => ({
  getDMQueue: () => ({ add: queueAdd }),
  getRedisConnection: () => redis.current,
}));

import type { reconcileComments as Sweep } from "@/lib/polling/comment-reconciler";
import type { reserveRefreshBudget as Reserve } from "@/lib/provider-data/budget";
import type { getUserMedia as Media } from "@/lib/instagram/provider";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const START = Date.UTC(2026, 11, 27, 12);
const zernio = fakeZernio();
let reconcileComments: typeof Sweep;
let sweepShare: (value?: string) => number;
let reserveRefreshBudget: typeof Reserve;
let getUserMedia: typeof Media;

function campaign(id: string, over: Record<string, unknown> = {}, account = "a1") {
  return {
    id,
    name: id,
    workspaceId: "w1",
    createdAt: new Date(START - 20 * DAY),
    postId: `post-${id}`,
    matchAnyPost: false,
    matchAnyWord: false,
    keywords: ["AI"],
    wholeWordMatch: true,
    publicReplyEnabled: false,
    scheduledTarget: null,
    socialAccount: {
      id: account,
      platformUserId: `ig-${account}`,
      username: account,
      accessToken: "",
      provider: "ZERNIO",
      workspaceId: "w1",
      zernioAccountId: `z-${account}`,
      zernioConnectionId: `key-${account}`,
    },
    ...over,
  };
}
const comment = (id: string, minutesAgo = 5, message = "AI") => ({
  id,
  message,
  createdTime: new Date(Date.now() - minutesAgo * MINUTE).toISOString(),
  from: { id: `person-${id}` },
});
async function sweepFor(minutes: number) {
  for (let i = 0; i < minutes; i++) {
    await reconcileComments();
    vi.advanceTimersByTime(MINUTE);
  }
}
const readPosts = () => zernio.state.reads.map((r) => r.postId);
const queued = () => queueAdd.mock.calls.map(([, data]) => data.commentId);

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  vi.stubGlobal("fetch", zernio.fetchMock);
  zernio.state.reset();
  redis.current = fakeRedis();
  queueAdd.mockReset();
  db.$queryRaw.mockReset().mockResolvedValue([]);
  db.deliveryLog.findMany.mockReset().mockResolvedValue([]);
  db.operationalEvent.create.mockReset().mockResolvedValue({});
  db.zernioConnection.findUnique.mockImplementation(
    async ({ where }: { where: { id: string } }) => ({ apiKey: where.id, workspaceId: "w1" })
  );
  // The sweep remembers ads, pauses and windows between runs; start clean.
  vi.resetModules();
  ({ reconcileComments, sweepShare } = await import("@/lib/polling/comment-reconciler"));
  ({ reserveRefreshBudget } = await import("@/lib/provider-data/budget"));
  ({ getUserMedia } = await import("@/lib/instagram/provider"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("share of the limit", () => {
  it("defaults to 25% and ignores values outside 1 to 50", () => {
    expect(sweepShare("40")).toBe(0.4);
    for (const value of ["", "0", "51", "100", "-1", "lots"])
      expect(sweepShare(value)).toBe(0.25);
  });

  it("never reads more than 15 posts a minute per key, and keys do not share", async () => {
    db.automation.findMany.mockResolvedValue([
      ...Array.from({ length: 40 }, (_, i) => campaign(`a${i}`)),
      ...Array.from({ length: 40 }, (_, i) => campaign(`b${i}`, {}, "a2")),
    ]);
    await reconcileComments();
    await reconcileComments();
    expect(zernio.state.reads).toHaveLength(30);
    expect(zernio.state.refused).toBe(0);
  });

  it("leaves room for replies with page refreshes running, also when two keys share one limit", async () => {
    db.automation.findMany.mockResolvedValue([
      ...Array.from({ length: 100 }, (_, i) => campaign(`a${i}`)),
      ...Array.from({ length: 100 }, (_, i) => campaign(`b${i}`, {}, "a2")),
    ]);
    const contexts = ["key-a1", "key-a2"].map((apiKey) => ({
      provider: "ZERNIO" as const, apiKey, accountId: "x", instagramId: "x",
    }));
    // As the refresh worker does: up to 4 at once, each taking its call first.
    const refresh = () =>
      Promise.all(
        [0, 1, 2, 3].map(async (i) => {
          for (let n = 0; n < 15; n++)
            if (!(await reserveRefreshBudget(contexts[i % 2], { main: 1 })))
              await getUserMedia({ context: contexts[i % 2], limit: 1 });
        })
      );
    const mostUsed = async (poolOf: (key: string) => string, otherUse: number) => {
      vi.advanceTimersByTime(MINUTE);
      Object.assign(zernio.state, { poolOf, otherUse, mostUsed: 0 });
      await Promise.all([reconcileComments(), refresh()]);
      return zernio.state.mostUsed;
    };
    expect(await mostUsed((key) => key, 0)).toBe(30);
    // One call each may already be on its way when the count reaches half.
    expect(await mostUsed(() => "shared", 0)).toBeLessThanOrEqual(36);
    expect(await mostUsed(() => "shared", 35)).toBeLessThanOrEqual(41);
    expect(zernio.state.refused).toBe(0);
  });

  it("stands back while automations and page loads are using the limit", async () => {
    db.automation.findMany.mockResolvedValue(
      Array.from({ length: 40 }, (_, i) => campaign(`c${i}`))
    );
    zernio.state.otherUse = 35;
    await reconcileComments();
    // The first answer reveals how little is left.
    expect(zernio.state.reads).toHaveLength(1);
    zernio.state.otherUse = 0;
    vi.advanceTimersByTime(MINUTE);
    await reconcileComments();
    expect(zernio.state.reads).toHaveLength(16);
  });
});

describe("rotation", () => {
  it("continues with the posts the last sweep did not reach", async () => {
    db.automation.findMany.mockResolvedValue(
      Array.from({ length: 40 }, (_, i) => campaign(`c${i}`))
    );
    await sweepFor(3);
    expect(new Set(readPosts()).size).toBe(40);
    expect(readPosts()).toHaveLength(40);
  });

  it("continues after a restart", async () => {
    db.automation.findMany.mockResolvedValue(
      Array.from({ length: 30 }, (_, i) => campaign(`c${i}`))
    );
    await sweepFor(1);
    vi.resetModules();
    ({ reconcileComments } = await import("@/lib/polling/comment-reconciler"));
    await sweepFor(1);
    expect(new Set(readPosts()).size).toBe(30);
  });

  it("covers the largest live account: quiet posts within 31 minutes, active within 11", async () => {
    const active = Array.from({ length: 10 }, (_, i) => `hot${i}`);
    db.automation.findMany.mockResolvedValue([
      ...Array.from({ length: 112 }, (_, i) => campaign(`quiet${i}`)),
      ...active.map((id) => campaign(id)),
    ]);
    for (const id of active)
      zernio.state.comments.set(`post-${id}`, [comment(id, 1, "no keyword")]);
    await sweepFor(180);

    const longest = (prefix: string) => {
      const last = new Map<string, number>();
      let max = 0;
      for (const { postId, at } of zernio.state.reads) {
        if (!postId.startsWith(prefix)) continue;
        max = Math.max(max, at - (last.get(postId) ?? at));
        last.set(postId, at);
      }
      for (const at of last.values()) max = Math.max(max, Date.now() - at);
      return max / MINUTE;
    };
    expect(longest("post-hot")).toBeLessThanOrEqual(11);
    expect(longest("post-quiet")).toBeLessThanOrEqual(31);
    expect(zernio.state.refused).toBe(0);
  });

  it("still reaches quiet posts when active ones fill the whole share", async () => {
    const active = Array.from({ length: 200 }, (_, i) => `hot${i}`);
    db.automation.findMany.mockResolvedValue([
      ...active.map((id) => campaign(id)),
      ...Array.from({ length: 20 }, (_, i) => campaign(`quiet${i}`)),
    ]);
    for (const id of active)
      zernio.state.comments.set(`post-${id}`, [comment(id, 1, "no keyword")]);
    await sweepFor(60);
    const before = zernio.state.reads.length;
    await sweepFor(60);
    const later = readPosts().slice(before);
    for (let i = 0; i < 20; i++) expect(later).toContain(`post-quiet${i}`);
  });

  it("checks a new campaign's post first, even on a post it already knows", async () => {
    const old = Array.from({ length: 30 }, (_, i) => campaign(`c${i}`));
    db.automation.findMany.mockResolvedValue(old);
    await sweepFor(2);
    db.automation.findMany.mockResolvedValue([
      ...old,
      campaign("new", { postId: "post-c3", createdAt: new Date() }),
    ]);
    vi.advanceTimersByTime(MINUTE);
    const before = zernio.state.reads.length;
    await reconcileComments();
    expect(readPosts()[before]).toBe("post-c3");
  });
});

describe("failures", () => {
  it("stops the account at a 429 until the limit resets, then goes on", async () => {
    db.automation.findMany.mockResolvedValue([
      ...Array.from({ length: 5 }, (_, i) => campaign(`c${i}`)),
      campaign("other", {}, "a2"),
    ]);
    zernio.state.otherUse = 60;
    await reconcileComments();
    expect(zernio.state.refused).toBe(2); // one per key, not one per post
    vi.advanceTimersByTime(MINUTE / 2);
    await reconcileComments();
    expect(zernio.state.refused).toBe(2);

    zernio.state.otherUse = 0;
    vi.advanceTimersByTime(MINUTE / 2);
    await reconcileComments();
    expect(new Set(readPosts()).size).toBe(6);
  });

  it("does not let a broken post hold up the others or use up the share", async () => {
    db.automation.findMany.mockResolvedValue([campaign("gone"), campaign("fine")]);
    zernio.state.failing.set("post-gone", 400);
    await sweepFor(29);
    expect(readPosts().sort()).toEqual(["post-fine", "post-gone"]);
  });

  it("retries a temporary failure at the active interval", async () => {
    db.automation.findMany.mockResolvedValue([campaign("c")]);
    zernio.state.failing.set("post-c", 503);
    await sweepFor(11);
    expect(zernio.state.reads).toHaveLength(2);
  });
});

describe("shared reads", () => {
  it("reads a post once for all its campaigns and queues each comment once", async () => {
    db.automation.findMany.mockResolvedValue([
      campaign("one", { postId: "shared" }),
      campaign("two", { postId: "shared" }),
      campaign("price", { postId: "shared", keywords: ["PRICE"] }),
    ]);
    zernio.state.comments.set("shared", [
      comment("both"),
      comment("other", 5, "PRICE"),
      comment("neither", 5, "hello"),
    ]);
    await reconcileComments();
    expect(readPosts()).toEqual(["shared"]);
    expect(queued().sort()).toEqual(["both", "other"]);
  });

  it("queues a comment while any of the post's campaigns still owes an answer", async () => {
    db.automation.findMany.mockResolvedValue([
      campaign("one", { postId: "shared" }),
      campaign("two", { postId: "shared" }),
    ]);
    zernio.state.comments.set("shared", [comment("half"), comment("done")]);
    const sent = (automationId: string, commentId: string) => ({ automationId, commentId, status: "SENT" });
    db.deliveryLog.findMany.mockResolvedValue([
      sent("one", "half"), sent("one", "done"), sent("two", "done"),
    ]);
    await reconcileComments();
    expect(queued()).toEqual(["half"]);
  });

  it("does not answer for a campaign that started after the comment", async () => {
    db.automation.findMany.mockResolvedValue([
      campaign("old", { postId: "shared", keywords: ["OTHER"] }),
      campaign("new", { postId: "shared", createdAt: new Date(START - MINUTE) }),
    ]);
    zernio.state.comments.set("shared", [comment("early", 30)]);
    await reconcileComments();
    expect(queued()).toEqual([]);
  });

  it("stops paging once a page reaches past the lookback", async () => {
    db.automation.findMany.mockResolvedValue([campaign("c")]);
    zernio.state.pageSize = 2;
    zernio.state.comments.set("post-c", [
      comment("1", 5), comment("2", 10), comment("3", 20),
      comment("4", 5 * 24 * 60), comment("5", 6 * 24 * 60), comment("6", 7 * 24 * 60),
    ]);
    await reconcileComments();
    expect(zernio.state.reads).toHaveLength(2);
    expect(queued().sort()).toEqual(["1", "2", "3"]);
  });
});

describe("a scheduled post's first check", () => {
  it("runs at once whatever the schedule and share say", async () => {
    db.automation.findMany.mockResolvedValue([campaign("c")]);
    await reconcileComments();
    zernio.state.otherUse = 40;
    await reconcileComments("c");
    expect(zernio.state.reads).toHaveLength(2);
  });

  it("asks for another attempt when it is refused", async () => {
    db.automation.findMany.mockResolvedValue([campaign("c")]);
    zernio.state.otherUse = 60;
    await expect(reconcileComments("c")).rejects.toThrow("another attempt");
  });
});
