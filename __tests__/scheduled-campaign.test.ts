import { beforeEach, describe, expect, it, vi } from "vitest";
import { copyCampaignConfig, validatePendingCampaign } from "@/lib/campaigns/config";

const { db, add, sweep } = vi.hoisted(() => ({
  db: {
    $transaction: vi.fn(), $queryRaw: vi.fn(), automation: { create: vi.fn() },
    scheduledPostTarget: { findUnique: vi.fn(), findFirst: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    webhookEvent: { findMany: vi.fn() }, operationalEvent: { create: vi.fn() },
  },
  add: vi.fn(), sweep: vi.fn(),
}));
vi.mock("@/lib/db/client", () => ({ prisma: db }));
vi.mock("@/lib/polling/comment-reconciler", () => ({ reconcileComments: sweep }));
vi.mock("@/lib/queue/client", () => ({ getDMQueue: () => ({ add }), THREADS_REPLY_JOB_NAME: "threads-reply" }));

import { activatePublishedTarget, recoverPublishedComments } from "@/lib/posts/activate";

const config = { version: 1, name: "Guide", keywords: ["guide"], dmMessage: "Here is the guide." };
function target(platform = "INSTAGRAM") {
  return {
    postId: "logical", socialAccountId: "account", platform, provider: "META", campaignStatus: "ACTIVATING",
    campaignConfig: config, nativePostId: "native-parent", providerPostId: "provider", status: "PUBLISHED",
    publishedAt: new Date(), postUrl: "https://example.com/post", post: { workspaceId: "workspace", createdAt: new Date(Date.now() - 60000) },
    socialAccount: { workspaceId: "workspace", platform, provider: "META", platformUserId: "owner" },
  };
}
beforeEach(() => {
  vi.resetAllMocks();
  db.$transaction.mockImplementation(fn => fn(db));
  db.automation.create.mockResolvedValue({ id: "campaign" });
});

describe("scheduled campaign activation", () => {
  it("requires deliverable text when a thank-you is enabled", () => {
    expect(() => validatePendingCampaign("INSTAGRAM", { ...config, followUpEnabled: true, followUpMessage: "  " })).toThrow("Add a follow-up message.");
  });

  it.each(["INSTAGRAM", "THREADS"])("creates a scoped active %s campaign exactly once for the native parent", async platform => {
    const row = target(platform);
    db.scheduledPostTarget.findUnique.mockResolvedValue(row);
    db.scheduledPostTarget.update.mockImplementation(({data}) => Object.assign(row, data));
    await activatePublishedTarget("target");
    await activatePublishedTarget("target");
    expect(db.automation.create).toHaveBeenCalledTimes(1);
    expect(db.automation.create).toHaveBeenCalledWith(expect.objectContaining({data: expect.objectContaining({
      workspaceId: "workspace", socialAccountId: "account", isActive: true, postId: "native-parent", matchAnyPost: false,
    })}));
    expect(row.campaignStatus).toBe("ACTIVE");
  });

  it.each([{status: "PUBLICATION_UNKNOWN"}, {nativePostId: null}, {socialAccount: { workspaceId: "other" }}])(
    "requires a verified native post and its matching account", async changes => {
      db.scheduledPostTarget.findUnique.mockResolvedValue({ ...target(), ...changes });
      await expect(activatePublishedTarget("target")).rejects.toThrow();
      expect(db.automation.create).not.toHaveBeenCalled();
    },
  );

  it("does nothing when automation is disabled", async () => {
    db.scheduledPostTarget.findUnique.mockResolvedValue({ ...target(), campaignStatus: "NOT_CONFIGURED", campaignConfig: null });
    await activatePublishedTarget("target");
    expect(db.automation.create).not.toHaveBeenCalled();
  });

  it("validates configuration before any write and leaves the confirmed publication intact", async () => {
    db.scheduledPostTarget.findUnique.mockResolvedValue({ ...target(), campaignConfig: { version: 3 } });
    await expect(activatePublishedTarget("target")).rejects.toThrow();
    expect(db.scheduledPostTarget.update).not.toHaveBeenCalled();
    expect(db.automation.create).not.toHaveBeenCalled();
  });
});

describe("scheduled configuration", () => {
  it("copies settings and link destinations without execution or tracking identities", () => {
    const copy = copyCampaignConfig({ ...config, keywords: ["guide"], isActive: false, id: "source", postId: "old",
      socialAccountId: "previous", trackedLinks: [{ destinationUrl: "https://example.com/guide", slug: "old-clicks" }],
      deliveryLogs: ["sent"], isActivePreviously: true,
    });
    expect(copy.trackedDestinationUrl).toBe("https://example.com/guide");
    expect(copy).not.toHaveProperty("id");
    expect(copy).not.toHaveProperty("deliveryLogs");
    expect(copy).not.toHaveProperty("postId");
    expect(validatePendingCampaign("INSTAGRAM", copy).name).toBe("Guide");
  });
  it("rejects Instagram-only settings on Threads and client-provided execution state", () => {
    expect(() => validatePendingCampaign("THREADS", { ...config, followUpEnabled: true })).toThrow();
    expect(() => validatePendingCampaign("INSTAGRAM", { ...config, postId: "unverified" })).toThrow();
  });
});

it("recovers only early Threads replies for the verified account and post, through a stable job", async () => {
  const row = target("THREADS");
  db.scheduledPostTarget.findFirst.mockResolvedValue({ ...row, activatedAt: new Date(), campaignId: "campaign",
    campaign: { isActive: true, postId: row.nativePostId, socialAccountId: row.socialAccountId } });
  const event = (account: string, post: string) => ({ field: "replies", value: {
    id: "comment", text: "guide", username: "reader", root_post: { id: post, owner_id: account },
  } });
  db.webhookEvent.findMany.mockResolvedValue([{ id: "notification", payload: { topic: "moderate",
    values: [event("owner", "native-parent"), event("wrong-owner", "native-parent"), event("owner", "wrong-post")],
  } }]);
  await recoverPublishedComments("target");
  expect(db.webhookEvent.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: {
    workspaceId: "workspace", object: "threads", createdAt: {gte: row.post.createdAt, lte: expect.any(Date)},
  } }));
  expect(add).toHaveBeenCalledTimes(1);
  expect(add).toHaveBeenCalledWith("threads-reply", expect.objectContaining({
    campaignId: "campaign", accountConnectionId: "account", rootPostId: "native-parent",
  }), {jobId: "replay_target_Y29tbWVudA"});
});

it("replays an early Instagram webhook and polls the same campaign, even when confirmation came later", async () => {
  const row = target();
  db.scheduledPostTarget.findFirst.mockResolvedValue({ ...row, activatedAt: new Date(), campaignId: "campaign",
    campaign: { isActive: true, postId: row.nativePostId, socialAccountId: row.socialAccountId } });
  const change = (id: string, media: string, from: string) => ({ field: "comments", value: {
    id, media: { id: media }, text: "guide", from: { id: from, username: from },
  } });
  db.webhookEvent.findMany.mockResolvedValue([{id: "event", payload: {object: "instagram", entry: [{
    id: "owner", changes: [
      change("early", "native-parent", "reader"), change("unrelated", "another-post", "reader"), change("own", "native-parent", "owner"),
    ],
  }]}}]);
  await recoverPublishedComments("target");
  expect(add).toHaveBeenCalledTimes(1);
  expect(add).toHaveBeenCalledWith("process-comment", expect.objectContaining({
    accountConnectionId: "account", campaignId: "campaign", commentId: "early",
  }), expect.anything());
  expect(sweep).toHaveBeenCalledWith("campaign");
});

it("leaves comment recovery pending when the queue is unavailable", async () => {
  const row = target();
  db.scheduledPostTarget.findFirst.mockResolvedValue({ ...row, activatedAt: new Date(), campaignId: "campaign",
    campaign: { isActive: true, postId: row.nativePostId, socialAccountId: row.socialAccountId } });
  db.webhookEvent.findMany.mockResolvedValue([]);
  sweep.mockRejectedValue(new Error("Redis unavailable"));
  await expect(recoverPublishedComments("target")).rejects.toThrow();
  expect(db.scheduledPostTarget.updateMany).not.toHaveBeenCalled();
});
