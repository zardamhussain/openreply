import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { Client } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "../app/generated/prisma/client";

process.env.ENCRYPTION_KEY ??= "0".repeat(64);

const state = vi.hoisted(() => ({
  db: undefined as unknown as import("../app/generated/prisma/client").PrismaClient,
  workspaceId: "w1" as string | null,
  budget: true,
  healthy: true,
  requested: [] as import("../lib/provider-data/store").SnapshotRef[],
}));
vi.mock("@/lib/db/client", () => ({ get prisma() { return state.db; } }));
vi.mock("@/lib/auth", () => ({ getCurrentWorkspaceId: async () => state.workspaceId }));
vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => ({ eval: async () => (state.budget ? 1 : 0), get: async () => null, set: async () => "OK" }),
  getDMQueue: () => ({ add: vi.fn() }),
  MESSAGE_JOB_NAME: "message",
  POSTBACK_JOB_NAME: "postback",
}));
vi.mock("@/lib/ops/worker-health", () => ({ getWorkerHealth: async () => ({ healthy: state.healthy }) }));
vi.mock("@/lib/provider-data/queue", () => ({
  withinASecond: <T,>(work: Promise<T>) => work,
  requestRefresh: async (ref: import("../lib/provider-data/store").SnapshotRef) => {
    state.requested.push(ref);
    return true;
  },
}));

import { GET as getOverview } from "../app/api/instagram/overview/route";
import { GET as getConversations, POST as sendMessage } from "../app/api/instagram/conversations/route";
import { GET as getThread } from "../app/api/instagram/conversations/[id]/route";
import { encryptToken } from "../lib/meta/oauth";
import { runRefresh } from "../lib/provider-data/refresh";
import type { SnapshotRef } from "../lib/provider-data/store";
import { loadSaved } from "../lib/provider-data/view";
import { processInstagramWebhook } from "../lib/queue/process-webhook";

const databaseUrl = process.env.TEST_DATABASE_URL;
const schema = `provider_data_${randomBytes(4).toString("hex")}`;
let sql: Client;

type Reply = { status?: number; body?: unknown; headers?: Record<string, string> };
const replies = new Map<string, Reply | (() => Promise<Reply>)>();
const calls: string[] = [];
/** Reply to Zernio paths containing `part`. */
const zernio = (part: string, reply: Reply | (() => Promise<Reply>)) => replies.set(part, reply);

const list: SnapshotRef = { workspaceId: "w1", socialAccountId: "a1", kind: "conversations", key: "" };
const thread: SnapshotRef = { ...list, kind: "thread", key: "c1" };
const overview: SnapshotRef = { ...list, kind: "overview", key: "25" };
const MESSAGES = "/inbox/conversations/c1/messages";
const LIST = "/inbox/conversations?";

const conversation = (id: string, username: string) => ({
  id, participantId: id, participantUsername: username, updatedTime: "2026-12-27T10:00:00Z", lastMessage: "x",
});
const listed = (...rows: unknown[]): Reply => ({ body: { data: rows, meta: { accountsQueried: 1, accountsFailed: 0 } } });
const message = (id: string, text: string, minutesAgo: number, direction = "incoming") => ({
  id, message: text, direction, senderId: direction === "incoming" ? "c1" : "ig-a1",
  createdAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
});
const get = async (route: (r: NextRequest) => Promise<Response>, query: string) => {
  const response = await route(new NextRequest(`https://open.example/api?${query}`));
  return { status: response.status, ...(await response.json()) };
};
const getThreadBody = async (id = "c1", account = "a1") =>
  get((r) => getThread(r, { params: Promise.resolve({ id }) }), `instagramAccountId=${account}`);
const row = (ref: SnapshotRef) =>
  state.db.providerSnapshot.findFirstOrThrow({ where: { socialAccountId: ref.socialAccountId, kind: ref.kind, key: ref.key } });
const makeStale = (ref: SnapshotRef) =>
  state.db.providerSnapshot.updateMany({
    where: { socialAccountId: ref.socialAccountId, kind: ref.kind },
    data: { fetchedAt: new Date(Date.now() - 60 * 60_000), nextAttemptAt: null },
  });

describe.skipIf(!databaseUrl)("saved provider data on real PostgreSQL", () => {
  beforeAll(async () => {
    sql = new Client({ connectionString: databaseUrl });
    await sql.connect();
    await sql.query(`CREATE SCHEMA "${schema}"`);
    await sql.query(`SET search_path TO "${schema}"`);
    const root = path.join(__dirname, "..", "prisma", "migrations");
    for (const dir of readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort())
      await sql.query(readFileSync(path.join(root, dir, "migration.sql"), "utf8"));
    state.db = new PrismaClient({
      adapter: new PrismaPg({ connectionString: databaseUrl, options: `-c search_path=${schema}` }, { schema }),
    });
    await state.db.user.create({ data: { id: "owner", email: "saved@example.test" } });
  }, 60_000);

  afterAll(async () => {
    await state.db?.$disconnect();
    if (sql) {
      await sql.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await sql.end();
    }
  });

  beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    Object.assign(state, { workspaceId: "w1", budget: true, healthy: true, requested: [] });
    replies.clear();
    calls.length = 0;
    vi.stubGlobal("fetch", async (url: string) => {
      const target = String(url).replace("https://zernio.com/api/v1", "");
      calls.push(target);
      const found = [...replies].find(([part]) => target.includes(part))?.[1];
      const reply = typeof found === "function" ? await found() : (found ?? { status: 404 });
      return new Response(JSON.stringify(reply.body ?? {}), { status: reply.status ?? 200, headers: reply.headers });
    });
    await state.db.workspace.deleteMany();
    for (const [workspaceId, accounts] of [["w1", ["a1", "a2"]], ["w2", ["b1"]]] as const) {
      await state.db.workspace.create({ data: { id: workspaceId, name: workspaceId, ownerId: "owner" } });
      const connectionId = `connection-${workspaceId}`;
      await state.db.zernioConnection.create({
        // A key of its own per test: what is left of a limit is remembered.
        data: { id: connectionId, workspaceId, apiKey: encryptToken(randomBytes(8).toString("hex")), webhookSecret: "x" },
      });
      for (const id of accounts)
        await state.db.socialAccount.create({
          data: {
            id, workspaceId, platformUserId: `ig-${id}`, username: id, accessToken: "", provider: "ZERNIO",
            zernioAccountId: `z-${id}`, zernioConnectionId: connectionId,
          },
        });
    }
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("answers from saved data without calling the provider, and asks for a refresh when stale", async () => {
    zernio(LIST, listed(conversation("c1", "ana")));
    await runRefresh(list);
    expect(calls).toHaveLength(1);

    const fresh = await get(getConversations, "instagramAccountId=a1");
    expect(fresh.data.conversations[0].contact).toEqual({ id: "c1", username: "ana" });
    expect(fresh.data.freshness).toMatchObject({ refreshing: false, error: null });
    expect(state.requested).toHaveLength(0);

    await makeStale(list);
    zernio(LIST, () => new Promise(() => {})); // The provider hangs.
    const stale = await get(getConversations, "instagramAccountId=a1");
    expect(stale.data.conversations).toHaveLength(1);
    expect(stale.data.freshness.refreshing).toBe(true);
    expect(state.requested).toEqual([list]);
    expect(calls).toHaveLength(1);
  });

  it("keeps accounts and workspaces apart", async () => {
    zernio("accountId=z-a1", listed(conversation("c1", "ana")));
    zernio("accountId=z-a2", listed(conversation("c2", "ben")));
    await runRefresh(list);
    await runRefresh({ ...list, socialAccountId: "a2" });
    const names = async (account: string) =>
      (await get(getConversations, `instagramAccountId=${account}`)).data?.conversations.map(
        (c: { contact: { username: string } }) => c.contact.username
      );
    expect(await names("a1")).toEqual(["ana"]);
    expect(await names("a2")).toEqual(["ben"]);
    expect((await getThreadBody("c2", "a1")).status).toBe(404);

    state.workspaceId = "w2";
    expect((await get(getConversations, "instagramAccountId=a1")).status).toBe(400);
    // Nor through a forged job or reference.
    calls.length = 0;
    await runRefresh({ ...list, workspaceId: "w2" });
    expect(calls).toHaveLength(0);
    const forged = await loadSaved({ ...list, workspaceId: "w2" }, new Date(0), { waitMs: 0 });
    expect(forged.status).toBe("pending");
  });

  it("drops saved data with the account, also when a refresh is still running", async () => {
    let answer!: (reply: Reply) => void;
    zernio(MESSAGES, { body: { messages: [message("m1", "hi", 5)] } });
    await runRefresh(thread);
    zernio(LIST, () => new Promise((resolve) => (answer = resolve)));
    const running = runRefresh(list);
    await vi.waitFor(() => expect(answer).toBeDefined());
    await state.db.socialAccount.deleteMany({ where: { id: "a1", workspaceId: "w1" } });
    expect(await state.db.providerSnapshot.count()).toBe(0);
    answer(listed(conversation("c1", "ana")));
    await running;
    expect(await state.db.providerSnapshot.count()).toBe(0);
  });

  it("keeps showing saved data when the provider fails, and says so", async () => {
    zernio(LIST, listed(conversation("c1", "ana")));
    await runRefresh(list);
    await makeStale(list);
    zernio(LIST, { status: 503 });
    await runRefresh(list);
    const body = await get(getConversations, "instagramAccountId=a1");
    expect(body.data.conversations).toHaveLength(1);
    expect(body.data.freshness).toMatchObject({ refreshing: false, error: { code: "PROVIDER" } });
    expect(Date.now() - Date.parse(body.data.freshness.updatedAt)).toBeGreaterThan(50 * 60_000);
    // Backed off: neither a page nor a leftover job calls again.
    expect(state.requested).toHaveLength(0);
    calls.length = 0;
    await runRefresh(list);
    expect(calls).toHaveLength(0);
  });

  it("reports an expired session instead of an empty inbox", async () => {
    zernio(LIST, { body: { data: [], meta: { accountsQueried: 0, accountsFailed: 0 } } });
    await runRefresh(list);
    const inbox = await get(getConversations, "instagramAccountId=a1");
    expect(inbox).toMatchObject({ status: 500, success: false });
    expect(inbox.error).toContain("session expired");

    zernio("/posts", { status: 401 });
    await runRefresh(overview);
    const page = await get(getOverview, "instagramAccountId=a1");
    expect(page).toMatchObject({ status: 401, account: { id: "a1" } });
    expect(page.error).toContain("session expired");
    expect(page.accounts).toHaveLength(2);
  });

  it("still accepts an inbox that is really empty", async () => {
    zernio(LIST, listed());
    await runRefresh(list);
    expect((await get(getConversations, "instagramAccountId=a1")).data.conversations).toEqual([]);
  });

  it("waits for the very first load and explains a missing worker", async () => {
    zernio(LIST, listed(conversation("c1", "ana")));
    const first = get(getConversations, "instagramAccountId=a1");
    await vi.waitFor(() => expect(state.requested).toHaveLength(1));
    await runRefresh(list);
    expect((await first).data.conversations).toHaveLength(1);

    const pending = await loadSaved(overview, new Date(0), { waitMs: 0 });
    expect(pending.status).toBe("pending");
    state.healthy = false;
    const down = await loadSaved(overview, new Date(0), { waitMs: 0 });
    expect(down).toMatchObject({ status: "error", message: expect.stringContaining("worker is not running") });
  });

  it("makes no request when the automations need what is left of the limit", async () => {
    const reset = Math.ceil(Date.now() / 1000) + 30;
    zernio(LIST, {
      ...listed(conversation("c1", "ana")),
      headers: { "x-ratelimit-remaining": "30", "x-ratelimit-reset": String(reset) },
    });
    await runRefresh(list);
    await makeStale(list);
    calls.length = 0;
    const retryAt = await runRefresh(list);
    expect(calls).toHaveLength(0);
    expect(retryAt?.getTime()).toBe(reset * 1000 + 500);
    const body = await get(getConversations, "instagramAccountId=a1");
    expect(body.data.freshness).toMatchObject({ refreshing: true, error: null });
    expect(state.requested).toHaveLength(0);
  });

  it("makes no request once refreshes used their own share", async () => {
    state.budget = false;
    expect(await runRefresh(overview)).toBeInstanceOf(Date);
    expect(calls).toHaveLength(0);
  });

  it("waits as long as a 429 says, even if the user presses refresh", async () => {
    zernio(LIST, listed(conversation("c1", "ana")));
    await runRefresh(list);
    await makeStale(list);
    zernio(LIST, { status: 429, headers: { "retry-after": "300" } });
    await runRefresh(list);
    await state.db.providerSnapshot.updateMany({ data: { attemptedAt: new Date(Date.now() - 20_000) } });
    const body = await get(getConversations, "instagramAccountId=a1&refresh=1");
    expect(body.data.freshness).toMatchObject({ refreshing: false, error: { code: "RATE_LIMITED" } });
    expect(state.requested).toHaveLength(0);
    expect((await row(list)).nextAttemptAt!.getTime()).toBeGreaterThan(Date.now() + 290_000);
  });

  it("shows an incoming message at once, without a provider call", async () => {
    zernio(MESSAGES, { body: { messages: [message("m1", "hi", 60)] } });
    zernio(LIST, listed(conversation("c0", "zoe"), conversation("c1", "ana")));
    await runRefresh(list);
    await runRefresh(thread);
    calls.length = 0;
    const deliver = (extra = {}) =>
      processInstagramWebhook({
        provider: "ZERNIO", workspaceId: "w1",
        payload: {
          object: "instagram",
          entry: [{ id: "ig-a1", time: 0, messaging: [{ conversationId: "c1", sender: { id: "c1" }, message: { mid: "m2", text: "anyone?" }, ...extra }] }],
        },
      });
    await deliver();
    await deliver(); // Webhooks can be delivered twice.
    expect(calls).toHaveLength(0);
    const body = await getThreadBody();
    expect(body.data.messages.map((m: { text: string }) => m.text)).toEqual(["hi", "anyone?"]);
    expect(body.data.messages[1]).not.toHaveProperty("local");
    expect(body.data.freshness.refreshing).toBe(true);
    expect((await get(getConversations, "instagramAccountId=a1")).data.conversations[0].id).toBe("c1");
    expect(state.requested.map((r) => r.kind).sort()).toEqual(["conversations", "thread"]);
  });

  it("does not open the reply window on a message without the provider's time", async () => {
    zernio(MESSAGES, { body: { messages: [message("m1", "hi", 25 * 60)] } });
    await runRefresh(thread);
    expect((await getThreadBody()).data.messagingWindow.state).toBe("closed");
    const deliver = (mid: string, timestamp?: number) =>
      processInstagramWebhook({
        provider: "ZERNIO", workspaceId: "w1",
        payload: { object: "instagram", entry: [{ id: "ig-a1", time: 0, messaging: [{ timestamp, conversationId: "c1", sender: { id: "c1" }, message: { mid, text: mid } }] }] },
      });
    await deliver("no-time");
    expect((await getThreadBody()).data.messagingWindow.state).toBe("unknown");
    await deliver("timed", Date.now());
    expect((await getThreadBody()).data.messagingWindow.state).toBe("open");
  });

  it("shows a sent message at once, and keeps it while the provider lags", async () => {
    zernio(LIST, listed(conversation("c1", "ana")));
    zernio(MESSAGES, { body: { messages: [message("m1", "hi", 60)], messageId: "sent-1" } });
    await runRefresh(list);
    await runRefresh(thread);
    const send = () =>
      sendMessage(new NextRequest("https://open.example/api", {
        method: "POST",
        body: JSON.stringify({ instagramAccountId: "a1", recipientId: "c1", text: "hello" }),
      }));
    expect((await send()).status).toBe(200);
    const texts = async () => (await getThreadBody()).data.messages.map((m: { text: string }) => m.text);
    expect(await texts()).toEqual(["hi", "hello"]);
    await runRefresh(thread); // Still lists only "hi".
    expect(await texts()).toEqual(["hi", "hello"]);
    zernio(MESSAGES, { body: { messages: [message("m9", "hello", 0, "outgoing"), message("m1", "hi", 60)] } });
    await state.db.providerSnapshot.updateMany({ data: { invalidatedAt: new Date() } });
    await runRefresh(thread);
    expect(await texts()).toEqual(["hi", "hello"]);
  });

  it("asks Instagram about every send, whatever the saved window says", async () => {
    zernio(LIST, listed(conversation("c1", "ana")));
    zernio(MESSAGES, { body: { messages: [message("m1", "hi", 5)] } });
    await runRefresh(list);
    await runRefresh(thread);
    expect((await getThreadBody()).data.messagingWindow.state).toBe("open");
    zernio(MESSAGES, { status: 400 });
    const response = await sendMessage(new NextRequest("https://open.example/api", {
      method: "POST",
      body: JSON.stringify({ instagramAccountId: "a1", recipientId: "c1", text: "hello" }),
    }));
    expect(response.status).toBe(502);
    expect((await getThreadBody()).data.messages).toHaveLength(1);
  });

  it("keeps complete insights when a limit cuts a later refresh short", async () => {
    const posts = [1, 2].map((n) => ({ id: `p${n}`, message: "", createdTime: "2026-12-01T00:00:00Z", mediaType: "image", likeCount: n }));
    zernio("/posts", { body: { posts } });
    for (const { id } of posts)
      zernio(`postId=${id}`, { body: { platformAnalytics: [{ platformPostId: id, accountId: "z-a1", analytics: { lastUpdated: "x", reach: 100 } }] } });
    await runRefresh(overview);
    const before = await get(getOverview, "instagramAccountId=a1&from=2026-11-01&tz=Asia/Kolkata");
    expect(before.data).toMatchObject({ insightsAvailable: true, coverage: "complete", totals: { posts: 2, reach: 200, likes: 3 } });
    expect((await get(getOverview, "instagramAccountId=a1&from=2026-12-02")).data.totals.posts).toBe(0);
    expect((await get(getOverview, "instagramAccountId=a1&from=2026-13-01")).status).toBe(400);

    await makeStale(overview);
    zernio("postId=p2", { status: 429 });
    await runRefresh(overview);
    const after = await get(getOverview, "instagramAccountId=a1&from=2026-11-01&tz=Asia/Kolkata");
    expect(after.data.totals.reach).toBe(200);
    expect(after.data.freshness.error.code).toBe("RATE_LIMITED");
  });

  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);
  const savePosts = (size: number, count: number, accountId = "a1") =>
    state.db.providerSnapshot.create({
      data: {
        workspaceId: "w1", socialAccountId: accountId, kind: "overview", key: String(size), fetchedAt: new Date(),
        data: {
          insightsAvailable: true, followers: null,
          // One post a day, newest first.
          posts: Array.from({ length: count }, (_, i) => ({
            id: `p${i}`, caption: null, permalink: null, thumbnailUrl: null, mediaType: "IMAGE",
            timestamp: daysAgo(i).toISOString(), views: 1, reach: 1, likes: 1, comments: 1, saved: 1, shares: 1,
          })),
        },
      },
    });
  const since = (days: number) => `instagramAccountId=a1&from=${daysAgo(days).toISOString().slice(0, 10)}`;

  it("says when Zernio's 25 posts do not reach back to the start of the range", async () => {
    await savePosts(25, 25);
    const week = await get(getOverview, since(6));
    expect(week.data).toMatchObject({ coverage: "complete", totals: { posts: 7, views: 7 } });
    const quarter = await get(getOverview, since(89));
    expect(quarter.data).toMatchObject({ coverage: "partial", loaded: { posts: 25 }, totals: { posts: 25 } });
    expect(quarter.data.loaded.oldest.slice(0, 10)).toBe(daysAgo(24).toISOString().slice(0, 10));
    expect((await get(getOverview, "instagramAccountId=a1")).data.coverage).toBe("partial");
    // Changing the range asked nobody for anything.
    expect(state.requested).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it("fetches more Meta posts only for a range that needs them, and shows what it has meanwhile", async () => {
    await state.db.socialAccount.update({ where: { id: "a1" }, data: { provider: "META", zernioAccountId: null, zernioConnectionId: null } });
    await savePosts(50, 50);
    expect((await get(getOverview, since(29))).data).toMatchObject({ coverage: "complete", totals: { posts: 30 } });
    expect(state.requested).toHaveLength(0);

    const waiting = await get(getOverview, since(89));
    expect(waiting.data).toMatchObject({ coverage: "loading", totals: { posts: 50 }, freshness: { refreshing: true } });
    expect(state.requested.map((ref) => ref.key)).toEqual(["100"]);

    await savePosts(100, 100);
    state.requested = [];
    expect((await get(getOverview, since(89))).data).toMatchObject({ coverage: "complete", totals: { posts: 90 } });
    expect(state.requested).toHaveLength(0);

    // All time goes straight to the largest size, and a failure keeps the rest.
    await state.db.providerSnapshot.create({
      data: {
        workspaceId: "w1", socialAccountId: "a1", kind: "overview", key: "500", attemptedAt: new Date(Date.now() + 60_000),
        nextAttemptAt: new Date(Date.now() + 600_000), failures: 1, errorCode: "RATE_LIMITED", errorMessage: "slow down",
      },
    });
    expect((await get(getOverview, "instagramAccountId=a1")).data).toMatchObject({
      coverage: "partial", totals: { posts: 50 }, freshness: { refreshing: false, error: { code: "RATE_LIMITED" } },
    });
  });
});
