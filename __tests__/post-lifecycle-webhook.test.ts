import { beforeEach, expect, it, vi } from "vitest";
import { wakePublicationFromWebhook } from "@/lib/posts/webhook";

const db = vi.hoisted(() => ({
  target: vi.fn(),
  receipt: vi.fn(),
  wake: vi.fn(),
}));
vi.mock("@/lib/db/client", () => ({
  prisma: {
    $transaction: (run: (tx: object) => Promise<void>) =>
      run({
        scheduledPostTarget: { findFirst: db.target, updateMany: db.wake },
        webhookEvent: { createMany: db.receipt },
      }),
  },
}));
const payload = {
  event: "post.platform.published",
  id: "event",
  account: { accountId: "remote-account" },
  post: {
    id: "remote",
    platforms: [{ platform: "instagram", status: "published" }],
  },
};
beforeEach(() => {
  vi.resetAllMocks();
  db.target.mockResolvedValue({ id: "target" });
  db.receipt.mockResolvedValue({ count: 1 });
});
it("accepts a verified publication hint only for the matching workspace, connection, account, remote post and unresolved state", async () => {
  await wakePublicationFromWebhook(payload, "workspace", "connection");
  expect(db.target.mock.calls[0][0].where).toEqual({
    providerPostId: "remote",
    provider: "ZERNIO",
    post: { workspaceId: "workspace" },
    socialAccount: {
      workspaceId: "workspace",
      zernioConnectionId: "connection",
      zernioAccountId: { in: ["remote-account"] },
    },
    status: { in: ["PUBLISHING", "PUBLICATION_UNKNOWN"] },
  });
  expect(db.wake.mock.calls[0][0].data).toEqual({
    nextAttemptAt: expect.any(Date),
  });
});
it("deduplicates signed deliveries and ignores late failures for terminal targets", async () => {
  db.receipt.mockResolvedValueOnce({ count: 0 });
  await wakePublicationFromWebhook(payload, "workspace", "connection");
  db.target.mockResolvedValue(null);
  await wakePublicationFromWebhook(
    {
      ...payload,
      event: "post.failed",
      account: undefined,
      post: { _id: "remote", platforms: [{ accountId: "remote-account" }] },
    },
    "workspace",
    "connection",
  );
  expect(db.receipt).toHaveBeenCalledTimes(1);
  expect(db.wake).not.toHaveBeenCalled();
});
it("ignores provider samples and leaves existing comment handling intact", async () => {
  expect(
    await wakePublicationFromWebhook(
      { ...payload, test: true },
      "workspace",
      "connection",
    ),
  ).toBe(true);
  expect(
    await wakePublicationFromWebhook(
      { event: "comment.received" },
      "workspace",
      "connection",
    ),
  ).toBe(false);
  expect(db.target).not.toHaveBeenCalled();
});
