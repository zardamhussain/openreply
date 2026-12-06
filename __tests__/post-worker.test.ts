import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  PublicationRateLimitError,
  PublicationRejectedError,
} from "@/lib/scheduler/provider";
import { processPostJob, reconcilePostJobs } from "@/lib/posts/worker";
import { getPostStatus } from "@/lib/posts/status";
import type { ScheduledPostTarget } from "@/app/generated/prisma/client";

const stubs = vi.hoisted(() => ({
  prepare: vi.fn(),
  ready: vi.fn(),
  publish: vi.fn(),
  verify: vi.fn(),
  resolve: vi.fn(),
  activate: vi.fn(),
  recover: vi.fn(),
  read: vi.fn(),
  write: vi.fn(),
  updateMany: vi.fn(),
  findMany: vi.fn(),
  add: vi.fn(),
  heartbeat: vi.fn(),
  event: vi.fn(),
}));
vi.mock("@/lib/scheduler/provider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/scheduler/provider")>()),
  preparePublication: stubs.prepare,
  checkPreparation: stubs.ready,
  publishPrepared: stubs.publish,
  verifyPublication: stubs.verify,
  resolveUnknownPublication: stubs.resolve,
}));
vi.mock("@/lib/posts/activate", () => ({
  activatePublishedTarget: stubs.activate,
  recoverPublishedComments: stubs.recover,
}));
vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => ({ set: stubs.heartbeat }),
}));
vi.mock("@/lib/posts/jobs", () => ({
  getPostQueue: () => ({ addBulk: stubs.add }),
  POST_QUEUE: "posts",
  SCHEDULER_HEARTBEAT: "health",
}));
vi.mock("@/lib/db/client", () => ({
  prisma: {
    $transaction: (run: (tx: object) => Promise<unknown>) =>
      run({
        $queryRaw: vi.fn(),
        scheduledPostTarget: {
          findUnique: stubs.read,
          update: stubs.write,
          updateMany: stubs.updateMany,
        },
        operationalEvent: { create: stubs.event },
      }),
    scheduledPostTarget: { findMany: stubs.findMany },
  },
}));

const job = { postId: "post", targetId: "target", revision: 2 };
function fixture() {
  return {
    id: "target",
    postId: "post",
    status: "SCHEDULED",
    provider: "META",
    platform: "INSTAGRAM",
    attempts: 0,
    campaignAttempts: 0,
    campaignStatus: "PENDING",
    nextAttemptAt: null,
    leaseUntil: null,
    leaseToken: null,
    providerPostId: null,
    containerId: null,
    nativePostId: null,
    post: {
      revision: 2,
      workspaceId: "ws",
      caption: "test",
      media: [],
      scheduledAt: new Date(0),
      cancelledAt: null,
    },
    socialAccount: {
      provider: "META",
      platform: "INSTAGRAM",
      workspaceId: "ws",
    },
  };
}
let row = fixture();
type Update = Partial<ScheduledPostTarget> & {
  campaignAttempts?: number | { increment: number };
};
function apply(data: Update) {
  const entries = Object.entries(data).map(([k, v]) => [
    k,
    typeof v === "object" && v !== null && "increment" in v
      ? row.campaignAttempts + Number(v.increment)
      : v,
  ]);
  Object.assign(row, Object.fromEntries(entries));
}
beforeEach(() => {
  vi.resetAllMocks();
  row = fixture();
  stubs.read.mockImplementation(() => structuredClone(row));
  stubs.write.mockImplementation(({ data }) => apply(data));
  stubs.updateMany.mockImplementation(({ where, data }) => {
    if (row.leaseToken !== where.leaseToken) return { count: 0 };
    apply(data);
    return { count: 1 };
  });
  stubs.prepare.mockResolvedValue("parent-container");
  stubs.ready.mockResolvedValue(true);
  stubs.publish.mockResolvedValue({ remotePostId: "provider-id" });
  stubs.verify.mockResolvedValue({
    nativePostId: "parent-post",
    permalink: "https://www.instagram.com/p/test",
  });
  stubs.activate.mockImplementation(() => {
    row.campaignStatus = "ACTIVE";
  });
});

describe("post lifecycle", () => {
  it.each(["INSTAGRAM", "THREADS"])(
    "confirms %s parent ID before activating",
    async (platform) => {
      row.platform = row.socialAccount.platform = platform;
      await processPostJob("activate", job);
      expect(stubs.activate).not.toHaveBeenCalled();
      await processPostJob("publish", job);
      expect(row.status).toBe("PUBLISHED");
      expect(row.nativePostId).toBe("parent-post");
      await processPostJob("activate", job);
      await processPostJob("publish", job);
      await processPostJob("activate", job);
      expect(stubs.publish).toHaveBeenCalledTimes(1);
      expect(stubs.activate).toHaveBeenCalledTimes(1);
    },
  );
  it("waits for asynchronous preparation and resumes the persisted container", async () => {
    stubs.ready.mockResolvedValueOnce(false);
    await processPostJob("publish", job);
    expect(stubs.publish).not.toHaveBeenCalled();
    row.nextAttemptAt = null;
    await processPostJob("publish", job);
    expect(stubs.prepare).toHaveBeenCalledTimes(1);
    expect(stubs.publish).toHaveBeenCalledWith(
      expect.anything(),
      "parent-container",
    );
  });
  it("preserves publication while campaign activation retries independently", async () => {
    await processPostJob("publish", job);
    stubs.activate.mockRejectedValueOnce(new Error("unavailable"));
    await processPostJob("activate", job);
    expect(row).toMatchObject({
      status: "PUBLISHED",
      campaignStatus: "RETRY_PENDING",
    });
    row.nextAttemptAt = null;
    await processPostJob("activate", job);
    expect(row.campaignStatus).toBe("ACTIVE");
    expect(stubs.publish).toHaveBeenCalledTimes(1);
  });
  it("leaves disabled campaigns unconfigured", async () => {
    row.campaignStatus = "NOT_CONFIGURED";
    await processPostJob("publish", job);
    await processPostJob("activate", job);
    expect(stubs.activate).not.toHaveBeenCalled();
  });
  it("recovers interrupted submission only through a read-only lookup", async () => {
    row.status = "PUBLISHING";
    stubs.resolve.mockResolvedValue(null);
    await processPostJob("publish", job);
    expect(row.status).toBe("PUBLICATION_UNKNOWN");
    expect(stubs.publish).not.toHaveBeenCalled();
    stubs.resolve.mockResolvedValue({ remotePostId: "found" });
    row.nextAttemptAt = null;
    // An explicit reconciliation sets a due timestamp.
    Object.assign(row, { nextAttemptAt: new Date(0) });
    await processPostJob("publish", job);
    expect(row.status).toBe("PUBLISHED");
    expect(stubs.publish).not.toHaveBeenCalled();
  });
  it("respects Retry-After for a definitively rate-limited submission", async () => {
    const earliest = Date.now() + 150000;
    stubs.publish.mockRejectedValueOnce(
      new PublicationRateLimitError("Rate limited", 150000),
    );
    await processPostJob("publish", job);
    expect(row.status).toBe("RETRY_PENDING");
    expect(
      (row.nextAttemptAt as Date | null)?.getTime(),
    ).toBeGreaterThanOrEqual(earliest);
    await processPostJob("publish", job);
    expect(stubs.publish).toHaveBeenCalledTimes(1);
  });
  it("retains a remote ID and prevents republishing if verification needs renewed credentials", async () => {
    stubs.verify.mockRejectedValueOnce(
      new PublicationRejectedError("Reconnect"),
    );
    await processPostJob("publish", job);
    expect(row).toMatchObject({
      status: "PUBLICATION_UNKNOWN",
      providerPostId: "provider-id",
    });
    Object.assign(row, { nextAttemptAt: new Date(0) });
    await processPostJob("publish", job);
    expect(row.status).toBe("PUBLISHED");
    expect(stubs.publish).toHaveBeenCalledTimes(1);
  });
  it("retains an uncertain result when a write times out", async () => {
    stubs.publish.mockRejectedValue(new Error("timeout"));
    await processPostJob("publish", job);
    expect(row.status).toBe("PUBLICATION_UNKNOWN");
    expect(row.containerId).toBe("parent-container");
  });
  it("ignores cancelled targets, stale revisions and active leases", async () => {
    await processPostJob("publish", { ...job, revision: 1 });
    row.status = "CANCELLED";
    await processPostJob("publish", job);
    Object.assign(row, {
      status: "SCHEDULED",
      leaseUntil: new Date(Date.now() + 120000),
    });
    await processPostJob("publish", job);
    expect(stubs.prepare).not.toHaveBeenCalled();
  });
  it("registers a remote schedule before its due time and polls without resubmission", async () => {
    row.post.scheduledAt = new Date(Date.now() + 3600000);
    await processPostJob("publish", job);
    expect(stubs.publish).not.toHaveBeenCalled();
    row.socialAccount.provider = row.provider = "ZERNIO";
    stubs.verify.mockResolvedValueOnce(null);
    await processPostJob("publish", job);
    expect(row.status).toBe("PUBLISHING");
    expect(row.providerPostId).toBe("provider-id");
    await processPostJob("publish", job);
    expect(stubs.publish).toHaveBeenCalledTimes(1);
  });
  it("recreates missing jobs from PostgreSQL with the same deterministic ID", async () => {
    stubs.findMany.mockResolvedValue([row]);
    await reconcilePostJobs();
    await reconcilePostJobs();
    expect(stubs.add.mock.calls[0]).toEqual(stubs.add.mock.calls[1]);
    expect(stubs.add.mock.calls[0][0][0].data).toEqual(job);
    expect(stubs.heartbeat).toHaveBeenCalledTimes(2);
  });
  it("shows an independently successful target in a partially failed post", () => {
    expect(getPostStatus(["PUBLISHED", "FAILED"])).toBe("PARTIAL");
  });
});

describe("YouTube targets", () => {
  it("hands the video title, visibility and category to the scheduler", async () => {
    Object.assign(row, {
      platform: "YOUTUBE",
      provider: "ZERNIO",
      videoTitle: "Build a REST API",
      videoVisibility: "unlisted",
      videoCategoryId: "27",
      socialAccount: {
        ...row.socialAccount,
        platform: "YOUTUBE",
        provider: "ZERNIO",
      },
    });
    stubs.verify.mockResolvedValueOnce({
      nativePostId: "abc123",
      permalink: "https://www.youtube.com/watch?v=abc123",
    });
    await processPostJob("publish", job);
    expect(stubs.publish).toHaveBeenCalledWith(
      expect.objectContaining({
        platform: "YOUTUBE",
        video: {
          title: "Build a REST API",
          visibility: "unlisted",
          categoryId: "27",
        },
      }),
      "parent-container",
    );
    expect(row).toMatchObject({
      status: "PUBLISHED",
      nativePostId: "abc123",
      postUrl: "https://www.youtube.com/watch?v=abc123",
    });
  });
});
