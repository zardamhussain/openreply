import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: {
    trackedLink: {
      findUnique: vi.fn(),
    },
    linkClick: {
      create: vi.fn(),
    },
  },
}));

vi.mock("@/lib/db/client", () => ({
  prisma: mockPrisma,
}));

import { GET } from "../app/r/[slug]/route";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("tracked link redirect route", () => {
  it("logs a workspace-isolated click and redirects to the destination", async () => {
    mockPrisma.trackedLink.findUnique.mockResolvedValue({
      id: "link_123",
      workspaceId: "workspace_123",
      automationId: "automation_123",
      destinationUrl: "https://example.com/offer",
      automation: {
        socialAccountId: "instagram_account_123",
      },
    });
    mockPrisma.linkClick.create.mockResolvedValue({});

    const response = await GET(
      new Request("https://manychat-alternative.com/r/abc123", {
        headers: {
          "user-agent": "vitest",
          referer: "https://instagram.com/",
          "x-forwarded-for": "203.0.113.10",
        },
      }) as Parameters<typeof GET>[0],
      { params: Promise.resolve({ slug: "abc123" }) }
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://example.com/offer");
    expect(mockPrisma.trackedLink.findUnique).toHaveBeenCalledWith({
      where: { slug: "abc123" },
      select: expect.any(Object),
    });
    expect(mockPrisma.linkClick.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        workspaceId: "workspace_123",
        automationId: "automation_123",
        socialAccountId: "instagram_account_123",
        trackedLinkId: "link_123",
        userAgent: "vitest",
        referrer: "https://instagram.com/",
      }),
    });
  });

  it("stores a valid recipient token and ignores a malformed one", async () => {
    mockPrisma.trackedLink.findUnique.mockResolvedValue({
      id: "link_123",
      workspaceId: "workspace_123",
      automationId: "automation_123",
      destinationUrl: "https://example.com/offer",
      automation: { socialAccountId: "instagram_account_123" },
    });
    mockPrisma.linkClick.create.mockResolvedValue({});
    const token = "AbCdEfGhIjKlMnOpQrSt_-";

    for (const [query, expected] of [
      [`?r=${token}`, token],
      ["?r=not-a-token", null],
      ["", null],
    ] as const) {
      const response = await GET(
        new Request(`https://manychat-alternative.com/r/abc123${query}`) as Parameters<
          typeof GET
        >[0],
        { params: Promise.resolve({ slug: "abc123" }) }
      );

      expect(response.headers.get("location")).toBe("https://example.com/offer");
      expect(mockPrisma.linkClick.create).toHaveBeenLastCalledWith({
        data: expect.objectContaining({ recipientHash: expected }),
      });
    }
  });

  it("redirects unknown slugs to the homepage without logging a click", async () => {
    mockPrisma.trackedLink.findUnique.mockResolvedValue(null);

    const response = await GET(
      new Request("https://manychat-alternative.com/r/missing") as Parameters<
        typeof GET
      >[0],
      { params: Promise.resolve({ slug: "missing" }) }
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://manychat-alternative.com/");
    expect(mockPrisma.linkClick.create).not.toHaveBeenCalled();
  });

  it("appends UTM parameters on web redirects using the social account and campaign tags", async () => {
    mockPrisma.trackedLink.findUnique.mockResolvedValue({
      id: "link_utm_web",
      workspaceId: "workspace_123",
      automationId: "automation_123",
      destinationUrl: "https://photogptai.com/",
      automation: {
        socialAccountId: "instagram_account_123",
        utmCampaign: "Christmas Bad Santa",
        utmContent: "Content Version",
        socialAccount: {
          platform: "INSTAGRAM",
          username: "photogpt_official",
        },
      },
    });
    mockPrisma.linkClick.create.mockResolvedValue({});

    const response = await GET(
      new Request("https://openreply.outblogai.com/r/utmweb") as Parameters<
        typeof GET
      >[0],
      { params: Promise.resolve({ slug: "utmweb" }) }
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "https://photogptai.com/?utm_source=instagram_photogpt_official&utm_medium=open_reply&utm_campaign=christmas_bad_santa&utm_content=content_version"
    );
  });

  it("encodes UTM parameters inside the referrer query param for Play Store redirects", async () => {
    mockPrisma.trackedLink.findUnique.mockResolvedValue({
      id: "link_utm_play",
      workspaceId: "workspace_123",
      automationId: "automation_123",
      destinationUrl:
        "https://play.google.com/store/apps/details?id=com.taic.photogptai",
      automation: {
        socialAccountId: "instagram_account_123",
        utmCampaign: "christmas_bad_santa",
        utmContent: null,
        socialAccount: {
          platform: "INSTAGRAM",
          username: "photogpt_official",
        },
      },
    });
    mockPrisma.linkClick.create.mockResolvedValue({});

    const response = await GET(
      new Request("https://openreply.outblogai.com/r/utmplay") as Parameters<
        typeof GET
      >[0],
      { params: Promise.resolve({ slug: "utmplay" }) }
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "https://play.google.com/store/apps/details?id=com.taic.photogptai&referrer=utm_source%3Dinstagram_photogpt_official%26utm_medium%3Dopen_reply%26utm_campaign%3Dchristmas_bad_santa"
    );
  });
});
