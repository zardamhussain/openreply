import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const mocks = vi.hoisted(() => ({
  socialAccountFindMany: vi.fn(),
  listPosts: vi.fn(),
  getPost: vi.fn(),
  savePost: vi.fn(),
  actOnPost: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({
  prisma: { socialAccount: { findMany: mocks.socialAccountFindMany } },
}));
vi.mock("@/lib/posts/query", () => ({
  accountFields: {
    id: true,
    username: true,
    platform: true,
    provider: true,
    tokenExpiresAt: true,
    publishingGranted: true,
  },
  listPosts: mocks.listPosts,
  getPost: mocks.getPost,
}));
vi.mock("@/lib/posts/mutate", () => ({
  savePost: mocks.savePost,
  actOnPost: mocks.actOnPost,
}));

import { callTool, listTools } from "@/lib/integrations/mcp";

const adminContext = {
  workspaceId: "ws-1",
  keyId: "grant-1",
  userId: "user-1",
  role: "ADMIN" as const,
  scopes: ["campaigns:read", "posts:read", "posts:write"],
};

describe("MCP post scheduling tools", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("exposes write tools only to owners and admins with posts:write", () => {
    expect(listTools(adminContext).map((t) => t.name)).toEqual([
      "list_campaigns",
      "get_campaign",
      "get_campaign_stats",
      "list_social_accounts",
      "list_posts",
      "get_post",
      "create_post",
      "update_post",
      "cancel_post",
    ]);

    expect(
      listTools({ ...adminContext, role: "MEMBER" }).map((t) => t.name),
    ).toEqual([
      "list_campaigns",
      "get_campaign",
      "get_campaign_stats",
      "list_social_accounts",
      "list_posts",
      "get_post",
    ]);
  });

  it("lists workspace social accounts without sensitive token fields", async () => {
    mocks.socialAccountFindMany.mockResolvedValue([
      { id: "yt-1", platform: "YOUTUBE", provider: "ZERNIO", username: "chan", name: "My Channel" },
    ]);
    const accounts = await callTool(adminContext, "list_social_accounts", {});
    expect(accounts).toHaveLength(1);
    const query = mocks.socialAccountFindMany.mock.calls[0][0];
    expect(query.where).toEqual({ workspaceId: "ws-1" });
    expect(query.select.accessToken).toBeUndefined();
  });

  it("schedules a YouTube video through savePost with defaults for idempotencyKey and timezone", async () => {
    mocks.savePost.mockResolvedValue({ id: "post-1", revision: 1 });
    const result = await callTool(adminContext, "create_post", {
      intent: "schedule",
      caption: "Full description",
      scheduledAt: "2026-12-10T10:00:00.000Z",
      media: [
        {
          url: "https://cdn.example.com/video.mp4",
          thumbnailUrl: "https://cdn.example.com/thumb.jpg",
          mimeType: "video/mp4",
        },
      ],
      targets: [
        {
          socialAccountId: "yt-1",
          videoTitle: "Demo video",
          videoVisibility: "public",
          videoCategoryId: "27",
          videoMadeForKids: false,
          videoSyntheticMedia: true,
        },
      ],
    });
    expect(result).toEqual({ id: "post-1", revision: 1 });
    const [writer, payload] = mocks.savePost.mock.calls[0];
    expect(writer).toEqual({ workspaceId: "ws-1", userId: "user-1" });
    expect(payload.timezone).toBe("UTC");
    expect(payload.idempotencyKey).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });

  it("blocks members from calling write tools even if posts:write is in scopes", async () => {
    await expect(
      callTool({ ...adminContext, role: "MEMBER" }, "cancel_post", {
        id: "post-1",
        revision: 1,
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(mocks.actOnPost).not.toHaveBeenCalled();
  });

  it("converts Zod validation errors from savePost into 400 ApiError", async () => {
    mocks.savePost.mockRejectedValueOnce(
      new z.ZodError([
        {
          code: "custom",
          path: ["media", 0, "thumbnailUrl"],
          message: "Enter a public HTTPS thumbnail image URL for each video.",
        },
      ]),
    );
    await expect(
      callTool(adminContext, "create_post", {
        intent: "draft",
        caption: "x",
        media: [],
        targets: [{ socialAccountId: "yt-1" }],
      }),
    ).rejects.toMatchObject({
      status: 400,
      message: "Enter a public HTTPS thumbnail image URL for each video.",
    });
  });

  it("updates and cancels posts via savePost and actOnPost", async () => {
    mocks.savePost.mockResolvedValue({ id: "post-1", revision: 2 });
    mocks.actOnPost.mockResolvedValue({ id: "post-1" });

    expect(
      await callTool(adminContext, "update_post", {
        id: "post-1",
        revision: 1,
        intent: "draft",
        caption: "Updated",
        media: [],
        targets: [{ socialAccountId: "yt-1" }],
      }),
    ).toEqual({ id: "post-1", revision: 2 });
    expect(mocks.savePost.mock.calls[0][2]).toBe("post-1");

    expect(
      await callTool(adminContext, "cancel_post", { id: "post-1", revision: 2 }),
    ).toEqual({ id: "post-1" });
    expect(mocks.actOnPost).toHaveBeenCalledWith(
      { workspaceId: "ws-1", userId: "user-1" },
      "post-1",
      { action: "cancel", revision: 2 },
    );
  });

  it("offers an optional aiGenerated on create_post and update_post and forwards it", async () => {
    for (const name of ["create_post", "update_post"]) {
      const schema = listTools(adminContext).find((t) => t.name === name)?.inputSchema as {
        properties: Record<string, { type: string; description: string }>;
        required: string[];
      };
      expect(schema.properties.aiGenerated.type).toBe("boolean");
      expect(schema.properties.aiGenerated.description).toContain("AI-generated");
      expect(schema.required).not.toContain("aiGenerated");
    }
    const post = {
      intent: "draft",
      caption: "x",
      media: [],
      targets: [{ socialAccountId: "ig-1" }],
    };
    mocks.savePost.mockResolvedValue({ id: "post-ai", revision: 1 });
    await callTool(adminContext, "create_post", { ...post, aiGenerated: true });
    await callTool(adminContext, "update_post", { ...post, id: "post-ai", revision: 1, aiGenerated: false });
    await callTool(adminContext, "create_post", post);
    const sent = mocks.savePost.mock.calls.map((call) => call[1]);
    expect(sent[0].aiGenerated).toBe(true);
    expect(sent[1].aiGenerated).toBe(false);
    expect(sent[2]).not.toHaveProperty("aiGenerated");
  });

  it("exposes and forwards Instagram collaborators on create_post and update_post", async () => {
    const tools = listTools(adminContext);
    for (const toolName of ["create_post", "update_post"]) {
      const schema = tools.find((t) => t.name === toolName)?.inputSchema as {
        properties: {
          targets: { items: { properties: Record<string, unknown> } };
        };
      };
      expect(schema.properties.targets.items.properties.collaborators).toEqual(
        expect.objectContaining({
          type: ["array", "null"],
          maxItems: 3,
        }),
      );
    }

    mocks.savePost.mockResolvedValue({ id: "post-collab", revision: 1 });
    await callTool(adminContext, "create_post", {
      intent: "publish",
      caption: "Collab post",
      media: [{ url: "https://cdn.example.com/photo.jpg", mimeType: "image/jpeg" }],
      targets: [
        {
          socialAccountId: "ig-1",
          collaborators: ["partner_brand", "creator_two"],
        },
      ],
    });
    expect(mocks.savePost.mock.calls[0][1].targets).toEqual([
      {
        socialAccountId: "ig-1",
        collaborators: ["partner_brand", "creator_two"],
      },
    ]);
  });

  it("exposes and forwards Instagram trialGraduationStrategy on create_post and update_post", async () => {
    const tools = listTools(adminContext);
    for (const toolName of ["create_post", "update_post"]) {
      const schema = tools.find((t) => t.name === toolName)?.inputSchema as {
        properties: {
          targets: { items: { properties: Record<string, unknown> } };
        };
      };
      expect(
        schema.properties.targets.items.properties.trialGraduationStrategy,
      ).toEqual(
        expect.objectContaining({
          type: ["string", "null"],
          enum: ["MANUAL", "SS_PERFORMANCE", null],
        }),
      );
    }

    mocks.savePost.mockResolvedValue({ id: "post-trial", revision: 1 });
    await callTool(adminContext, "create_post", {
      intent: "publish",
      caption: "Trial reel",
      media: [
        {
          url: "https://cdn.example.com/reel.mp4",
          thumbnailUrl: "https://cdn.example.com/thumb.jpg",
          mimeType: "video/mp4",
        },
      ],
      targets: [
        {
          socialAccountId: "ig-1",
          trialGraduationStrategy: "SS_PERFORMANCE",
        },
      ],
    });
    expect(mocks.savePost.mock.calls[0][1].targets).toEqual([
      {
        socialAccountId: "ig-1",
        trialGraduationStrategy: "SS_PERFORMANCE",
      },
    ]);
  });
});
