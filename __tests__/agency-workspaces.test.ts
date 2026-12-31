import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: {
    socialAccount: {
      count: vi.fn(),
      findFirst: vi.fn(),
    },
  },
}));

vi.mock("@/lib/db/client", () => ({
  prisma: mockPrisma,
}));

vi.mock("@/lib/zernio/learn-instagram-ids", () => ({ learnInstagramIds: vi.fn() }));

import {
  canConnectInstagramAccount,
  getWorkspaceInstagramAccount,
} from "../lib/instagram-accounts";
import {
  buildInvitationUrl,
  normalizeInvitationEmail,
} from "../lib/workspace-invitations";

beforeEach(() => {
  vi.resetAllMocks();
  mockPrisma.socialAccount.count.mockResolvedValue(0);
});

describe("agency workspace helpers", () => {
  it("allows reconnecting an account already owned by the workspace", async () => {
    mockPrisma.socialAccount.findFirst.mockResolvedValue({
      workspaceId: "workspace_123",
    });

    await expect(
      canConnectInstagramAccount({
        workspaceId: "workspace_123",
        instagramId: "ig_123",
        username: "shop",
      })
    ).resolves.toMatchObject({ allowed: true, reason: null });
  });

  it("blocks accounts already connected to another workspace", async () => {
    mockPrisma.socialAccount.findFirst.mockResolvedValue({
      workspaceId: "workspace_other",
    });

    await expect(
      canConnectInstagramAccount({
        workspaceId: "workspace_123",
        instagramId: "ig_123",
        username: "shop",
      })
    ).resolves.toMatchObject({
      allowed: false,
      reason: "already_connected",
    });
  });

  it("allows connecting additional accounts with no plan limit", async () => {
    mockPrisma.socialAccount.findFirst.mockResolvedValue(null);

    await expect(
      canConnectInstagramAccount({
        workspaceId: "workspace_123",
        instagramId: "ig_123",
        username: "shop",
      })
    ).resolves.toMatchObject({ allowed: true, reason: null });
  });

  it("selects a requested workspace account or falls back to the latest account", async () => {
    mockPrisma.socialAccount.findFirst.mockResolvedValue({ id: "account_1" });

    await getWorkspaceInstagramAccount("workspace_123", "account_1");
    expect(mockPrisma.socialAccount.findFirst).toHaveBeenCalledWith({
      where: {
        id: "account_1",
        workspaceId: "workspace_123",
        platform: "INSTAGRAM",
      },
    });

    await getWorkspaceInstagramAccount("workspace_123", "all");
    expect(mockPrisma.socialAccount.findFirst).toHaveBeenLastCalledWith({
      where: { workspaceId: "workspace_123", platform: "INSTAGRAM" },
      orderBy: { connectedAt: "desc" },
    });
  });

  it("normalizes invitation emails and builds invite URLs", () => {
    expect(normalizeInvitationEmail(" Team@Agency.COM ")).toBe(
      "team@agency.com"
    );
    expect(buildInvitationUrl("token_123", "https://manychat-alternative.com/")).toBe(
      "https://manychat-alternative.com/invite/token_123"
    );
  });
});



it("does not silently replace a Zernio connection through direct Meta OAuth", async () => {
  mockPrisma.socialAccount.findFirst.mockResolvedValue({ workspaceId: "workspace_123", provider: "ZERNIO" });
  await expect(canConnectInstagramAccount({ workspaceId: "workspace_123", instagramId: "ig_123", username: "shop" })).resolves.toMatchObject({ allowed: false, reason: "on_zernio" });
});
