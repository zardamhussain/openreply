import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  getCurrentWorkspaceId: vi.fn(),
  findFirst: vi.fn(),
  createZernioContext: vi.fn(),
  getZernioAccountProfile: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  getCurrentWorkspaceId: mocks.getCurrentWorkspaceId,
}));
vi.mock("@/lib/db/client", () => ({
  prisma: { socialAccount: { findFirst: mocks.findFirst } },
}));
vi.mock("@/lib/zernio/context", () => ({
  createZernioContext: mocks.createZernioContext,
}));
vi.mock("@/lib/zernio/read-content", () => ({
  getZernioAccountProfile: mocks.getZernioAccountProfile,
}));

import { GET } from "@/app/api/youtube/profile/route";

describe("GET /api/youtube/profile", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getCurrentWorkspaceId.mockResolvedValue("ws-1");
  });

  it("returns 401 when unauthenticated", async () => {
    mocks.getCurrentWorkspaceId.mockResolvedValueOnce(null);
    const res = await GET(new NextRequest("https://openreply.test/api/youtube/profile"));
    expect(res.status).toBe(401);
  });

  it("returns 400 when no YouTube account is connected", async () => {
    mocks.findFirst.mockResolvedValueOnce(null);
    const res = await GET(new NextRequest("https://openreply.test/api/youtube/profile?socialAccountId=yt-1"));
    expect(res.status).toBe(400);
  });

  it("returns the Zernio YouTube channel profile picture", async () => {
    mocks.findFirst.mockResolvedValueOnce({
      id: "yt-1",
      provider: "ZERNIO",
      zernioAccountId: "z-yt-1",
      zernioConnectionId: "conn-1",
    });
    mocks.createZernioContext.mockResolvedValueOnce({
      provider: "ZERNIO",
      apiKey: "zk_test",
      accountId: "z-yt-1",
      platform: "youtube",
    });
    mocks.getZernioAccountProfile.mockResolvedValueOnce({
      username: "mychannel",
      name: "My Channel",
      profilePictureUrl: "https://yt3.ggpht.com/avatar.jpg",
    });

    const res = await GET(new NextRequest("https://openreply.test/api/youtube/profile?socialAccountId=yt-1"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      data: {
        username: "mychannel",
        name: "My Channel",
        profilePictureUrl: "https://yt3.ggpht.com/avatar.jpg",
      },
    });
    expect(mocks.getZernioAccountProfile).toHaveBeenCalledWith({
      apiKey: "zk_test",
      accountId: "z-yt-1",
      platform: "youtube",
    });
  });
});
