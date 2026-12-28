import { randomUUID } from "node:crypto";
import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { actOnPost, savePost } from "@/lib/posts/mutate";
import { accountFields, getPost, listPosts } from "@/lib/posts/query";
import { getCampaign, getCampaignStats, listCampaigns } from "./campaigns";
import { requireScope, type McpScope, type ServiceContext } from "./auth";
import { ApiError } from "./http";

const idSchema = {
  type: "object",
  properties: { id: { type: "string", minLength: 1, maxLength: 100 } },
  required: ["id"],
  additionalProperties: false,
};

const mediaItemSchema = {
  type: "object",
  properties: {
    url: { type: "string", description: "Public HTTPS image or MP4 video URL." },
    thumbnailUrl: { type: "string", description: "Public HTTPS thumbnail image URL (required for video/mp4)." },
    mimeType: { type: "string", enum: ["image/jpeg", "image/png", "video/mp4"] },
  },
  required: ["url"],
  additionalProperties: false,
};

const targetItemSchema = {
  type: "object",
  properties: {
    socialAccountId: { type: "string", description: "Account ID from list_social_accounts." },
    caption: { type: ["string", "null"], description: "Optional destination-specific caption or YouTube description." },
    videoTitle: { type: ["string", "null"], description: "YouTube video title (max 100 chars)." },
    videoVisibility: { type: ["string", "null"], enum: ["public", "unlisted", "private", null] },
    videoCategoryId: { type: ["string", "null"], description: "YouTube category ID, e.g. '22' or '27'." },
    videoMadeForKids: { type: ["boolean", "null"] },
    videoSyntheticMedia: { type: ["boolean", "null"], description: "YouTube only: discloses realistic altered or synthetic content. aiGenerated on the post already covers it." },
    collaborators: {
      type: ["array", "null"],
      items: { type: "string" },
      maxItems: 3,
      description: "Instagram only: up to 3 collaborator usernames (with or without leading @).",
    },
    trialGraduationStrategy: {
      type: ["string", "null"],
      enum: ["MANUAL", "SS_PERFORMANCE", null],
      description:
        "Instagram single-video Reels only: publish as a Trial Reel shown to non-followers first ('MANUAL' or 'SS_PERFORMANCE').",
    },
    campaignConfig: { description: "Optional comment automation config (Instagram and Threads only; null for YouTube)." },
  },
  required: ["socialAccountId"],
  additionalProperties: false,
};

const postPayloadProperties = {
  intent: { type: "string", enum: ["draft", "schedule", "publish"] },
  caption: { type: "string" },
  aiGenerated: {
    type: "boolean",
    description:
      "Set true when the post contains AI-generated content, so Instagram and Threads show their own AI label and YouTube gets its altered or synthetic content disclosure. Applies to every target; the caption is never changed. Defaults to false on create_post; omitting it on update_post keeps the saved choice. OpenReply cannot change it after publishing.",
  },
  timezone: { type: "string", description: "IANA timezone, e.g. 'Asia/Kolkata' or 'UTC'. Defaults to 'UTC'." },
  scheduledAt: { type: "string", description: "ISO-8601 UTC timestamp (required when intent is 'schedule')." },
  idempotencyKey: { type: "string", description: "Optional UUID for safe retries." },
  media: { type: "array", items: mediaItemSchema },
  targets: { type: "array", items: targetItemSchema, minItems: 1 },
};

type ToolDef = {
  name: string;
  scope: McpScope;
  readOnly: boolean;
  destructive?: boolean;
  description: string;
  inputSchema: Record<string, unknown>;
};

const tools: ToolDef[] = [
  {
    name: "list_campaigns",
    scope: "campaigns:read",
    readOnly: true,
    description: "List up to 100 campaigns in this workspace; use get_campaign for complete settings and destination links.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_campaign",
    scope: "campaigns:read",
    readOnly: true,
    description: "Read campaign settings and ordered destination links. Missing links are null, not invented.",
    inputSchema: idSchema,
  },
  {
    name: "get_campaign_stats",
    scope: "campaigns:read",
    readOnly: true,
    description: "Read aggregate send outcomes and raw link requests, not recipient conversions.",
    inputSchema: idSchema,
  },
  {
    name: "list_social_accounts",
    scope: "posts:read",
    readOnly: true,
    description: "List connected Instagram, Threads, and YouTube accounts in this workspace for post scheduling.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "list_posts",
    scope: "posts:read",
    readOnly: true,
    description: "List scheduled, published, or draft posts in this workspace with optional filters.",
    inputSchema: {
      type: "object",
      properties: {
        platform: { type: "string", enum: ["INSTAGRAM", "THREADS", "YOUTUBE"] },
        status: { type: "string", enum: ["DRAFT", "SCHEDULED", "PUBLISHING", "PUBLISHED", "FAILED", "PUBLICATION_UNKNOWN", "CANCELLED"] },
        account: { type: "string" },
        from: { type: "string", description: "ISO-8601 UTC start bound." },
        to: { type: "string", description: "ISO-8601 UTC exclusive end bound." },
        page: { type: "integer", minimum: 1 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_post",
    scope: "posts:read",
    readOnly: true,
    description: "Read one scheduled or published post, its ordered media, and per-account publishing status.",
    inputSchema: idSchema,
  },
  {
    name: "create_post",
    scope: "posts:write",
    readOnly: false,
    description: "Create, schedule, or publish a post or video to connected Instagram, Threads, or YouTube accounts. Videos require a public HTTPS MP4 url and thumbnailUrl.",
    inputSchema: {
      type: "object",
      properties: postPayloadProperties,
      required: ["intent", "caption", "media", "targets"],
      additionalProperties: false,
    },
  },
  {
    name: "update_post",
    scope: "posts:write",
    readOnly: false,
    description: "Replace or reschedule an editable post using its current revision.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", minLength: 1, maxLength: 100 },
        revision: { type: "integer", minimum: 1 },
        ...postPayloadProperties,
      },
      required: ["id", "revision", "intent", "caption", "media", "targets"],
      additionalProperties: false,
    },
  },
  {
    name: "cancel_post",
    scope: "posts:write",
    readOnly: false,
    destructive: true,
    description: "Cancel an editable draft or scheduled post using its current revision.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", minLength: 1, maxLength: 100 },
        revision: { type: "integer", minimum: 1 },
      },
      required: ["id", "revision"],
      additionalProperties: false,
    },
  },
];

function isPostManager(role: ServiceContext["role"]) {
  return role === "OWNER" || role === "ADMIN";
}

function canWritePosts(context: ServiceContext) {
  return context.scopes.includes("posts:write") && Boolean(context.userId && isPostManager(context.role));
}

function requirePostWriter(context: ServiceContext) {
  requireScope(context, "posts:write");
  if (!context.userId || !isPostManager(context.role)) {
    throw new ApiError("An owner or admin can manage posts.", 403);
  }
  return { workspaceId: context.workspaceId, userId: context.userId };
}

function runPostCall<T>(work: () => Promise<T>): Promise<T> {
  return work().catch((error) => {
    if (error instanceof z.ZodError) {
      throw new ApiError(error.issues[0]?.message ?? "Invalid post arguments", 400);
    }
    throw error;
  });
}

export function listTools(context: ServiceContext) {
  return tools
    .filter((tool) => (tool.scope === "posts:write" ? canWritePosts(context) : context.scopes.includes(tool.scope)))
    .map(({ name, description, inputSchema, readOnly, destructive }) => ({
      name,
      description,
      inputSchema,
      annotations: {
        readOnlyHint: readOnly,
        destructiveHint: Boolean(destructive),
        idempotentHint: readOnly,
        openWorldHint: !readOnly,
      },
    }));
}

export async function callTool(context: ServiceContext, name: string, args: unknown) {
  const tool = tools.find((item) => item.name === name);
  if (!tool) throw new ApiError("Unknown tool", 404);
  requireScope(context, tool.scope);

  if (name === "list_campaigns") {
    if (!z.object({}).strict().safeParse(args).success) throw new ApiError("Invalid tool arguments");
    return listCampaigns(context);
  }
  if (name === "get_campaign" || name === "get_campaign_stats") {
    const input = z.object({ id: z.string().min(1).max(100) }).strict().safeParse(args);
    if (!input.success) throw new ApiError("Campaign id required");
    return name === "get_campaign" ? getCampaign(context, input.data.id) : getCampaignStats(context, input.data.id);
  }
  if (name === "list_social_accounts") {
    if (!z.object({}).strict().safeParse(args).success) throw new ApiError("Invalid tool arguments");
    return prisma.socialAccount.findMany({
      where: { workspaceId: context.workspaceId },
      select: { ...accountFields, name: true },
      orderBy: [{ platform: "asc" }, { username: "asc" }],
    });
  }
  if (name === "list_posts") {
    const parsed = z.object({
      platform: z.enum(["INSTAGRAM", "THREADS", "YOUTUBE"]).optional(),
      status: z.enum(["DRAFT", "SCHEDULED", "PUBLISHING", "PUBLISHED", "FAILED", "PUBLICATION_UNKNOWN", "CANCELLED"]).optional(),
      account: z.string().min(1).max(100).optional(),
      from: z.iso.datetime().optional(),
      to: z.iso.datetime().optional(),
      page: z.number().int().min(1).max(100000).optional(),
    }).strict().safeParse(args ?? {});
    if (!parsed.success) throw new ApiError(parsed.error.issues[0]?.message ?? "Invalid post filters");
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(parsed.data)) {
      if (v !== undefined) params.set(k, String(v));
    }
    return runPostCall(() => listPosts(context.workspaceId, params));
  }
  if (name === "get_post") {
    const input = z.object({ id: z.string().min(1).max(100) }).strict().safeParse(args);
    if (!input.success) throw new ApiError("Post id required");
    return getPost(context.workspaceId, input.data.id);
  }

  const writer = requirePostWriter(context);
  if (name === "create_post") {
    if (!args || typeof args !== "object" || Array.isArray(args)) throw new ApiError("Invalid post arguments");
    const payload = args as Record<string, unknown>;
    return runPostCall(() =>
      savePost(writer, {
        ...payload,
        idempotencyKey: payload.idempotencyKey ?? randomUUID(),
        timezone: payload.timezone ?? "UTC",
      }),
    );
  }
  if (name === "update_post") {
    if (!args || typeof args !== "object" || Array.isArray(args)) throw new ApiError("Invalid post arguments");
    const { id, ...rest } = args as Record<string, unknown>;
    if (typeof id !== "string" || !id || id.length > 100) throw new ApiError("Post id required");
    return runPostCall(() =>
      savePost(
        writer,
        {
          ...rest,
          idempotencyKey: rest.idempotencyKey ?? randomUUID(),
          timezone: rest.timezone ?? "UTC",
        },
        id,
      ),
    );
  }
  if (name === "cancel_post") {
    const input = z.object({ id: z.string().min(1).max(100), revision: z.number().int().positive() }).strict().safeParse(args);
    if (!input.success) throw new ApiError("Post id and revision required");
    return runPostCall(() => actOnPost(writer, input.data.id, { action: "cancel", revision: input.data.revision }));
  }
  throw new ApiError("Unknown tool", 404);
}
