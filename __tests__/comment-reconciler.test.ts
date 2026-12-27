/**
 * Comment reconciliation — ad copies of a boosted post.
 *
 * Comments left on an ad carry the ad's own media id, so the sweep has to look
 * at those media too or a webhook Meta never delivers is lost for good.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { fakeRedis } from "./helpers/fake-redis";

const { mockPrisma, queueAdd, readComments, redis } = vi.hoisted(() => ({
  redis: { current: undefined as unknown },
  mockPrisma: {
    $queryRaw: vi.fn(),
    automation: { findMany: vi.fn() },
    deliveryLog: { findMany: vi.fn() },
    operationalEvent: { create: vi.fn() },
  },
  queueAdd: vi.fn(),
  readComments: vi.fn(),
}));
vi.mock("@/lib/queue/client", () => ({
  getDMQueue: () => ({ add: queueAdd }),
  getRedisConnection: () => redis.current,
}));
vi.mock("@/lib/instagram/provider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/instagram/provider")>()),
  createInstagramContext: async () => ({
    provider: "META",
    accessToken: "local-test",
  }),
  getRecentMediaComments: readComments,
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));

import {
  adMediaFor,
  reconcileComments,
} from "../lib/polling/comment-reconciler";

const POST = "18023946917554990";
const AD = "17899788633163100";

describe("adMediaFor", () => {
  beforeEach(() => {
    mockPrisma.$queryRaw.mockReset();
  });

  it("groups the ad media ids seen by post", async () => {
    mockPrisma.$queryRaw.mockResolvedValue([
      { postId: POST, mediaId: AD },
      { postId: POST, mediaId: "second-ad" },
      { postId: "other-post", mediaId: "other-ad" },
    ]);
    await expect(adMediaFor([POST, "other-post"])).resolves.toEqual(
      new Map([
        [POST, [AD, "second-ad"]],
        ["other-post", ["other-ad"]],
      ])
    );
  });

  it("drops the post itself and rows without a media id", async () => {
    mockPrisma.$queryRaw.mockResolvedValue([
      { postId: POST, mediaId: null },
      { postId: POST, mediaId: POST },
      { postId: POST, mediaId: AD },
    ]);
    await expect(adMediaFor([POST])).resolves.toEqual(new Map([[POST, [AD]]]));
  });

  it("does not query when no campaign has a post", async () => {
    await expect(adMediaFor([])).resolves.toEqual(new Map());
    expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
  });

  it("swallows a query failure, leaving the posts themselves still swept", async () => {
    mockPrisma.$queryRaw.mockRejectedValue(new Error("connection lost"));
    await expect(adMediaFor([POST])).resolves.toEqual(new Map());
  });
});

describe("comment polling does not recreate unsafe sends", () => {
  let clock = Date.now();
  afterAll(() => {
    vi.useRealTimers();
  });
  beforeEach(() => {
    // Far enough apart that nothing remembered from the last test applies.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime((clock += 60 * 60_000));
    redis.current = fakeRedis();
    queueAdd.mockReset();
    readComments.mockClear();
    mockPrisma.operationalEvent.create.mockResolvedValue({});
    mockPrisma.$queryRaw.mockResolvedValue([]);
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        id: "campaign",
        name: "Campaign",
        workspaceId: "workspace",
        createdAt: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000),
        postId: POST,
        matchAnyWord: false,
        keywords: ["AI"],
        publicReplyEnabled: true,
        socialAccount: {
          id: "connection",
          instagramId: "owner",
          username: "neuralbrieff.ai",
          provider: "META",
          accessToken: "test",
        },
      },
    ]);
    readComments.mockResolvedValue([
      {
        id: "old",
        text: "AI",
        from: { id: "reader" },
        timestamp: new Date().toISOString(),
      },
      {
        id: "new",
        text: "AI",
        from: { id: "another-reader" },
        timestamp: new Date().toISOString(),
      },
    ]);
  });
  it.each([
    { status: "FAILED", attempts: 1, deliveryUnconfirmed: true },
    { status: "FAILED", attempts: 3, deliveryUnconfirmed: false },
    {
      status: "FAILED",
      attempts: 1,
      errorMessage: "MetaApiError 1: An unknown error has occurred.",
    },
    { status: "PENDING", attempts: 1, deliveryUnconfirmed: true },
  ])(
    "leaves an unsafe old comment alone while continuing new comments: %j",
    async (state) => {
      mockPrisma.deliveryLog.findMany.mockResolvedValue([
        { automationId: "campaign", commentId: "old", publicReplySentAt: new Date(), ...state },
      ]);
      await reconcileComments();
      vi.advanceTimersByTime(5 * 60_000);
      await reconcileComments();
      expect(queueAdd).toHaveBeenCalledTimes(2);
      for (const [, data] of queueAdd.mock.calls)
        expect(data.commentId).toBe("new");
    },
  );

  it("does not enqueue the connected account's own comments when Zernio IDs differ", async () => {
    const [automation] = await mockPrisma.automation.findMany();
    automation.matchAnyWord = true;
    readComments.mockResolvedValue([
      { id: "self", text: "Sent you a DM! 📩", from: { id: "zernio-owner", username: "NeuralBrieff.AI" }, timestamp: new Date().toISOString() },
      { id: "reader", text: "AI", from: { id: "person", username: "reader" }, timestamp: new Date().toISOString() },
    ]);
    mockPrisma.deliveryLog.findMany.mockResolvedValue([]);

    await reconcileComments();

    expect(queueAdd).toHaveBeenCalledTimes(1);
    expect(queueAdd.mock.calls[0][1].commentId).toBe("reader");
  });

  it("does not enqueue an old comment already answered by the connected username", async () => {
    readComments.mockResolvedValue([
      { id: "answered", text: "AI", from: { id: "person" }, replies: { data: [{ id: "reply", from: { id: "zernio-owner", username: "NeuralBrieff.AI" } }] }, timestamp: new Date().toISOString() },
      { id: "reader", text: "AI", from: { id: "another-person" }, timestamp: new Date().toISOString() },
    ]);
    mockPrisma.deliveryLog.findMany.mockResolvedValue([]);

    await reconcileComments();

    expect(queueAdd).toHaveBeenCalledTimes(1);
    expect(queueAdd.mock.calls[0][1].commentId).toBe("reader");
  });

  it("does not poll comments from before the automation was created", async () => {
    const [automation] = await mockPrisma.automation.findMany();
    automation.createdAt = new Date(Date.now() - 60_000);
    readComments.mockResolvedValue([]);

    await reconcileComments();

    expect(readComments.mock.calls[0][0].sinceMs).toBe(automation.createdAt.getTime());
  });

  it("reads WebhookEvent once per sweep and still checks each post's ads", async () => {
    const [automation] = await mockPrisma.automation.findMany();
    mockPrisma.automation.findMany.mockResolvedValue([
      automation,
      { ...automation, id: "second", postId: "second-post" },
    ]);
    mockPrisma.$queryRaw.mockReset();
    mockPrisma.$queryRaw.mockResolvedValue([{ postId: POST, mediaId: AD }]);
    readComments.mockResolvedValue([]);

    await reconcileComments();

    expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(1);
    expect(readComments.mock.calls.map(([call]) => call.mediaId)).toEqual([
      POST,
      AD,
      "second-post",
    ]);
  });

  it("logs one row when every campaign on an account fails the same way", async () => {
    const [automation] = await mockPrisma.automation.findMany();
    mockPrisma.automation.findMany.mockResolvedValue([
      automation,
      { ...automation, id: "second", postId: "18000000000000002" },
    ]);
    mockPrisma.operationalEvent.create.mockClear();
    readComments.mockRejectedValue(new Error("HTTP 429"));

    await reconcileComments();
    vi.advanceTimersByTime(5 * 60_000);
    await reconcileComments();

    expect(mockPrisma.operationalEvent.create).toHaveBeenCalledTimes(1);
    expect(mockPrisma.operationalEvent.create.mock.calls[0][0].data).toMatchObject({
      level: "WARNING",
      payload: {
        error: "Comments: HTTP 429",
        failures: 2,
        campaignIds: ["campaign", "second"],
      },
    });
  });
});
