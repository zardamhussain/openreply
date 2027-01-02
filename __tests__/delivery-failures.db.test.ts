/** Refused DMs through the real job handler, database and log, with a fake Zernio. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/app/generated/prisma/client";
import { fakeRedis } from "./helpers/fake-redis";
import { openTestDatabase } from "./helpers/test-database";

type Job = { id: string; name: string; data: Record<string, unknown>; attemptsMade: number };
const state = vi.hoisted(() => ({
  db: undefined as unknown as PrismaClient,
  jobs: [] as unknown[],
  redis: undefined as unknown,
  handle: undefined as unknown,
  failed: undefined as unknown,
  alert: vi.fn(),
  releaseSlot: vi.fn(),
  reserve: vi.fn(),
}));
vi.mock("@/lib/db/client", () => ({
  get prisma() {
    return state.db;
  },
}));
vi.mock("@/lib/auth", () => ({ getCurrentWorkspaceId: async () => "w" }));
vi.mock("@/lib/meta/oauth", () => ({ decryptToken: (value: string) => value }));
vi.mock("@/lib/ops/worker-health", () => ({
  recordWorkerAlert: state.alert,
  getWorkerAlerts: async () => [],
  getWorkerHealth: async () => null,
}));
vi.mock("@/lib/utils/rate-limiter", () => ({
  reserveDMSlot: state.reserve,
  releaseDMSlot: state.releaseSlot,
}));
vi.mock("@/lib/queue/client", async (original) => ({
  ...(await original<typeof import("@/lib/queue/client")>()),
  getRedisConnection: () => state.redis,
  getDMQueue: () => ({
    add: async (name: string, data: Record<string, unknown>) => {
      state.jobs.push({ id: `job${state.jobs.length}`, name, data, attemptsMade: 0 });
    },
    getJobCounts: async () => ({}),
  }),
}));
vi.mock("bullmq", async (original) => ({
  ...(await original<typeof import("bullmq")>()),
  Worker: class {
    constructor(_name: string, handle: unknown) {
      state.handle = handle;
    }
    on(event: string, listener: unknown) {
      if (event === "failed") state.failed = listener;
    }
  },
}));
import { GET as diagnostics } from "@/app/api/admin/diagnostics/route";
import { describeDelivery } from "@/lib/provider-errors/describe";
import { createDMWorker } from "@/lib/queue/dm-worker";
import { reconcileComments } from "@/lib/polling/comment-reconciler";
import { writeSweepFailures } from "@/lib/polling/sweep-failures";

const url = process.env.TEST_DATABASE_URL;
const KEY = "zernio-key-of-this-workspace";
const TOKEN = "EAABsbCS1iHgBAOZCtoken0123456789abcdef";
const consumed = {
  error: `Refused for Jane Doe, token ${TOKEN}`,
  code: "platform_api_error",
  type: "platform_error",
  platformError: { code: 2, error_subcode: 1545133, message: TOKEN, error_user_msg: "You can't send media to Jane Doe unless they follow you." },
  details: { privateReplyConsumed: true },
  access_token: TOKEN,
};
const unknown = { error: `Something failed ${TOKEN}`, code: "platform_api_error" };

/** Answers to private replies, in order; then success. */
let answers: { status: number; body: unknown }[] = [];
let sweepAnswer: { status: number; body: unknown } | null = null;
let sends: { path: string; body: Record<string, unknown> }[] = [];
let lines: string[] = [];

/** Like BullMQ: up to 3 attempts, unless the error is unrecoverable. */
async function run(commentId: string) {
  const job: Job = {
    id: `comment_${commentId}`, name: "process-comment", attemptsMade: 0,
    data: {
      instagramAccountId: "ig", accountConnectionId: "a", commentId, commentText: "GUIDE for my private wedding",
      commenterId: `id_${commentId}`, commenterName: "Jane Doe", mediaId: "post",
    },
  };
  while (job.attemptsMade < 3) {
    try {
      await (state.handle as (job: Job) => Promise<void>)(job);
      return "completed";
    } catch (error) {
      job.attemptsMade += 1;
      (state.failed as (job: Job, error: unknown) => void)(job, error);
      await vi.waitFor(() => undefined);
      if ((error as Error).name === "UnrecoverableError") return "stopped";
    }
  }
  return "failed";
}
const privateReplies = () => sends.filter((s) => s.path.endsWith("/private-reply"));
const row = (commentId: string, automationId = "guide") =>
  state.db.deliveryLog.findUniqueOrThrow({ where: { automationId_commentId: { automationId, commentId } } });
const used = async () =>
  (await state.db.workspace.findUniqueOrThrow({ where: { id: "w" } })).dmsSentThisPeriod;

describe.skipIf(!url)("refused DMs", () => {
  let close: () => Promise<void>;
  beforeAll(async () => {
    const opened = await openTestDatabase(url!, "delivery_failures");
    state.db = opened.db;
    close = opened.close;
    await state.db.user.create({ data: { id: "u" } });
    await state.db.workspace.create({ data: { id: "w", name: "W", ownerId: "u" } });
    await state.db.zernioConnection.create({ data: { id: "z", workspaceId: "w", apiKey: KEY, webhookSecret: "s" } });
    await state.db.socialAccount.create({
      data: { id: "a", workspaceId: "w", platformUserId: "ig", username: "owner", accessToken: "", provider: "ZERNIO", zernioAccountId: "za", zernioConnectionId: "z" },
    });
    const shared = { workspaceId: "w", socialAccountId: "a", postId: "post", keywords: ["GUIDE"], dmMessage: "Here is your guide", createdAt: new Date(Date.now() - 86_400_000) };
    await state.db.automation.create({
      data: {
        ...shared, id: "guide", name: "Guide", requireFollow: true, openingDmEnabled: true, openingDmMessage: "Tap for the guide",
        openingDmButtonLabel: "Send it", publicReplyEnabled: true, publicReplyMessage: "Sent!",
      },
    });
    await state.db.automation.create({ data: { ...shared, id: "second", name: "Second", isActive: false, createdAt: new Date() } });
    vi.stubGlobal("fetch", vi.fn(async (input: string, init: RequestInit) => {
      const path = new URL(input).pathname;
      if (init.method !== "POST")
        return sweepAnswer
          ? Response.json(sweepAnswer.body, { status: sweepAnswer.status })
          : Response.json({ comments: [] });
      sends.push({ path, body: JSON.parse(String(init.body)) });
      const answer = path.endsWith("/private-reply") ? answers.shift() : undefined;
      return answer
        ? Response.json(answer.body, { status: answer.status })
        : Response.json({ messageId: "m", data: { commentId: "r" } });
    }));
    for (const method of ["log", "error", "warn"] as const)
      vi.spyOn(console, method).mockImplementation((...args) => void lines.push(args.map(String).join(" ")));
    state.redis = fakeRedis();
    createDMWorker();
  }, 60_000);
  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await close?.();
  });
  beforeEach(async () => {
    answers = []; sends = []; lines = []; sweepAnswer = null;
    state.alert.mockClear();
    state.releaseSlot.mockClear();
    state.reserve.mockReset().mockResolvedValue({ allowed: true, reserved: true });
    await state.db.operationalEvent.deleteMany();
  });

  const spent = { error: "Already sent", code: "platform_api_error", platformError: { code: -1, error_subcode: 2534023 }, details: { privateReplyConsumed: true } };

  it.each([
    ["1545133", consumed, "CANNOT_MESSAGE"],
    ["2534023", spent, "PRIVATE_REPLY_USED"],
    ["10900", { platformError: { code: 10900 } }, "PRIVATE_REPLY_USED"],
    ["only the flag", { details: { privateReplyConsumed: true } }, "PRIVATE_REPLY_USED"],
  ])("retries a refusal marked as spent (%s), and a later success keeps its reason", async (name, body, reason) => {
    const id = `retry-${name}`;
    const before = await used();
    answers = [{ status: 400, body }];
    expect(await run(id)).toBe("completed");
    expect(privateReplies()).toHaveLength(2);
    // The opening DM is unchanged on both attempts, and the public reply goes out once.
    for (const { body: sent } of privateReplies())
      expect(sent).toMatchObject({ message: "Tap for the guide", buttons: [{ type: "postback", title: "Send it" }] });
    expect(sends).toHaveLength(3);
    expect(await row(id)).toMatchObject({ status: "SENT", attempts: 2, errorMessage: null, failureReason: reason, failure: { status: 400 } });
    // Only the refused attempt gives its slot and quota back.
    expect(state.releaseSlot).toHaveBeenCalledTimes(1);
    expect(await used()).toBe(before + 1);
    expect(await run(id)).toBe("completed");
    expect(privateReplies()).toHaveLength(2);
  });

  it("uses all three attempts, logs each, and keeps the reason that came first", async () => {
    answers = [{ status: 400, body: consumed }, ...Array(4).fill({ status: 400, body: spent })];
    expect(await run("c1")).toBe("failed");
    await run("c1");
    expect(privateReplies()).toHaveLength(3);
    expect(await row("c1")).toMatchObject({
      status: "FAILED", attempts: 3, failureReason: "CANNOT_MESSAGE", deliveryUnconfirmed: false,
      errorMessage: "ZernioApiError 400: Zernio request failed (HTTP 400)",
      failure: { platformCode: 2, platformSubcode: 1545133, privateReplyConsumed: true },
    });
    expect(
      lines.filter((line) => line.includes("delivery_failed")).map((line) => {
        const { attempt, platformSubcode } = JSON.parse(line.slice(line.indexOf("{")));
        return [attempt, platformSubcode];
      })
    ).toEqual([[1, 1545133], [2, 2534023], [3, 2534023]]);
  });

  const notEligible = { error: "Not eligible", code: "platform_api_error", platformError: { code: 100, error_subcode: 2534025 } };
  const notFound = { error: "Commenter not found", code: "platform_api_error", platformError: { code: 100, error_subcode: 2534014 } };
  const cause = { platformCode: 2, platformSubcode: 1545133, privateReplyConsumed: true };

  it.each([
    ["2534025", [notEligible, notFound], { attempt: 3, platformCode: 100, platformSubcode: 2534014 }],
    ["2534014", [notFound, notEligible], { attempt: 3, platformCode: 100, platformSubcode: 2534025 }],
  ])("keeps 2/1545133 as the reason when the retry fails with 100/%s", async (name, later, latest) => {
    const id = `cause-${name}`;
    answers = [consumed, ...later].map((body) => ({ status: 400, body }));
    expect(await run(id)).toBe("failed");
    expect(privateReplies()).toHaveLength(3);
    const stored = await row(id);
    expect(stored).toMatchObject({ status: "FAILED", attempts: 3, failureReason: "CANNOT_MESSAGE", failure: { ...cause, latest } });
    const shown = describeDelivery(stored as unknown as Parameters<typeof describeDelivery>[0]);
    expect(shown.sentence).toMatch(/does not follow the account/);
    expect(shown.detail).toContain("Meta 2/1545133");
    expect(shown.latest).toMatchObject({ attempt: 3, codes: expect.stringContaining(`Meta 100/${latest.platformSubcode}`) });
    expect(JSON.stringify(stored.failure)).not.toContain(TOKEN);
  });

  it("keeps 2/1545133 when a retry after another refusal succeeds", async () => {
    answers = [{ status: 400, body: consumed }, { status: 400, body: notEligible }];
    expect(await run("cause-sent")).toBe("completed");
    expect(await row("cause-sent")).toMatchObject({
      status: "SENT", attempts: 3, errorMessage: null, failureReason: "CANNOT_MESSAGE",
      failure: { ...cause, latest: { attempt: 2, platformSubcode: 2534025 } },
    });
  });

  it("keeps the cause when a retry fails on our side", async () => {
    answers = [{ status: 400, body: consumed }];
    state.reserve.mockResolvedValueOnce({ allowed: true, reserved: true }).mockRejectedValueOnce(new Error("redis down"));
    expect(await run("cause-ours")).toBe("completed");
    expect(state.reserve).toHaveBeenCalledTimes(3);
    expect(await row("cause-ours")).toMatchObject({ status: "SENT", failureReason: "CANNOT_MESSAGE", failure: cause });
  });

  it("keeps the cause stored by a job that ran beside this one", async () => {
    answers = [{ status: 400, body: consumed }, { status: 400, body: notEligible }];
    const handle = state.handle as (job: unknown) => Promise<void>;
    const data = { instagramAccountId: "ig", accountConnectionId: "a", commentId: "cause-beside", commentText: "GUIDE", commenterId: "p", commenterName: "Jane Doe", mediaId: "post" };
    const job = (id: string) => ({ id, name: "process-comment", attemptsMade: 0, data });
    // The second job has read the row, then waits while the first one fails.
    let go = () => {};
    state.reserve.mockImplementationOnce(() => new Promise((resolve) => { go = () => resolve({ allowed: true, reserved: true }); }));
    const second = handle(job("second")).catch((error) => error);
    await vi.waitFor(() => expect(state.reserve).toHaveBeenCalledTimes(1));
    await expect(handle(job("first"))).rejects.toThrow("HTTP 400");
    go();
    await second;
    expect(await row("cause-beside")).toMatchObject({ failureReason: "CANNOT_MESSAGE", failure: { ...cause, latest: { platformSubcode: 2534025 } } });
  });

  it("still stores the last failure when the first is not the cause", async () => {
    answers = [{ status: 400, body: unknown }, { status: 400, body: notFound }, { status: 401, body: {} }];
    await run("no-cause");
    const { failureReason, failure } = await row("no-cause");
    expect(failureReason).toBe("LOGIN_EXPIRED");
    expect(failure).toEqual({ source: "ZERNIO", status: 401 });
  });

  it("does not skip another campaign because the first one was refused", async () => {
    await state.db.automation.update({ where: { id: "second" }, data: { isActive: true } });
    try {
      answers = Array(3).fill({ status: 400, body: consumed });
      expect(await run("c2")).toBe("failed");
      expect(await run("c2")).toBe("completed"); // a later sweep reaches the second one
      expect(privateReplies()).toHaveLength(4);
      expect(await row("c2", "second")).toMatchObject({ status: "SENT", attempts: 1 });
    } finally {
      await state.db.automation.update({ where: { id: "second" }, data: { isActive: false } });
    }
  });

  it("keeps the retries of an unknown 400, and remembers why the first try failed", async () => {
    answers = [{ status: 400, body: unknown }];
    expect(await run("c3")).toBe("completed");
    expect(privateReplies()).toHaveLength(2);
    expect(await row("c3")).toMatchObject({ status: "SENT", attempts: 2, errorMessage: null, failureReason: "UNKNOWN" });
    expect(await run("c3")).toBe("completed");
    expect(privateReplies()).toHaveLength(2);
  });

  it("gives up on an unknown 400 after the same three attempts", async () => {
    answers = Array(5).fill({ status: 400, body: unknown });
    expect(await run("c4")).toBe("failed");
    await run("c4");
    expect(privateReplies()).toHaveLength(3);
    await vi.waitFor(() => expect(state.alert).toHaveBeenCalledTimes(3));
    const events = await state.db.operationalEvent.findMany();
    expect(events).toHaveLength(3);
    expect(events[0].message).toContain("The request was refused without a clear reason. (HTTP 400 · platform_api_error)");
    expect(events[0].payload).toMatchObject({ reason: "UNKNOWN", failure: { status: 400 } });
  });

  it("never repeats a DM whose delivery is uncertain", async () => {
    answers = [{ status: 502, body: { code: "platform_api_error", details: { privateReplyOutcome: "unknown" } } }];
    expect(await run("c5")).toBe("stopped");
    expect(await run("c5")).toBe("completed");
    expect(privateReplies()).toHaveLength(1);
    expect(await row("c5")).toMatchObject({ deliveryUnconfirmed: true, failureReason: "TEMPORARY" });
    expect(state.releaseSlot).not.toHaveBeenCalled();
  });

  it("sends once when two jobs for a comment run side by side", async () => {
    await Promise.all([run("c6"), run("c6")]);
    expect(privateReplies()).toHaveLength(1);
  });

  it("writes one log line per failure, without text, names or secrets", async () => {
    answers = [{ status: 400, body: consumed }];
    await run("c7"); // sent on the second attempt
    const found = lines.filter((line) => line.includes("delivery_failed"));
    expect(found).toHaveLength(1);
    expect(JSON.parse(found[0].slice(found[0].indexOf("{")))).toMatchObject({
      leg: "dm", accountId: "a", campaignId: "guide", commentId: "c7", attempt: 1,
      reason: "CANNOT_MESSAGE", status: 400, platformCode: 2, platformSubcode: 1545133,
    });
    answers = Array(3).fill({ status: 400, body: unknown });
    await run("c8");
    await vi.waitFor(async () => expect(await state.db.operationalEvent.count()).toBe(3));
    const stored = JSON.stringify([
      (await state.db.deliveryLog.findMany()).map((log) => ({ ...log, commentText: "", commenterName: "" })),
      await state.db.operationalEvent.findMany(),
      state.alert.mock.calls,
      await (await diagnostics()).json().then((page) => page.data.dmFailures.map((f: object) => ({ ...f, commentText: "" }))),
      lines,
    ]);
    for (const secret of [TOKEN, "EAAB", KEY, "Jane", "wedding", "Tap for the guide"])
      expect(stored).not.toContain(secret);
  });

  it("keeps expected refusals out of Diagnostics' failures but counts them", async () => {
    answers = Array(3).fill({ status: 400, body: consumed });
    await run("c9");
    expect(state.alert).not.toHaveBeenCalled();
    expect(await state.db.operationalEvent.count()).toBe(0);
    const { data } = await (await diagnostics()).json();
    expect(data.dmFailures.map((f: { commentId: string }) => f.commentId)).not.toContain("c9");
    expect(data.expectedRefusals).toEqual([{ reason: "CANNOT_MESSAGE", count: await state.db.deliveryLog.count({ where: { failureReason: "CANNOT_MESSAGE", status: "FAILED" } }) }]);
  });

  it("records why the comment sweep was refused, one row for all its campaigns", async () => {
    sweepAnswer = { status: 400, body: { error: `Unsupported get request ${TOKEN}`, code: "platform_api_error", platformError: { code: 100, error_subcode: 33, fbtrace_id: "Trace_123" } } };
    await state.db.automation.update({ where: { id: "second" }, data: { isActive: true } });
    await reconcileComments();
    await writeSweepFailures({ force: true });
    const events = await state.db.operationalEvent.findMany({ where: { source: "SYSTEM" } });
    expect(events).toHaveLength(1);
    expect(events[0].message).toContain("Meta 400: Zernio request failed (HTTP 400) [UNKNOWN · HTTP 400 · platform_api_error · Meta 100/33] Unsupported get request [hidden]");
    expect(events[0].payload).toMatchObject({ reason: "UNKNOWN", failures: 2, failure: { platformSubcode: 33 } });
    expect(JSON.stringify(events)).not.toContain(TOKEN);
  });
});
