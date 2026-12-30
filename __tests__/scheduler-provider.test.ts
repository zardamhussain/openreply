import { it, expect, vi, beforeEach, afterEach } from "vitest";
const remote = vi.hoisted(() => vi.fn());
vi.mock("@/lib/zernio/client", async (imp) => ({
  ...(await imp<typeof import("@/lib/zernio/client")>()),
  zernioRequest: remote,
}));
vi.mock("@/lib/zernio/context", () => ({
  createZernioContext: async ({ platform }: { platform: string }) => ({
    apiKey: "key",
    accountId: "acct",
    platform,
  }),
}));
vi.mock("@/lib/meta/oauth", () => ({ decryptToken: () => "token" }));
import {
  preparePublication,
  checkPreparation,
  publishPrepared,
  resolveUnknownPublication,
  verifyPublication,
  type PublicationInput,
} from "@/lib/scheduler/provider";
const input: PublicationInput = {
  account: {
    provider: "META",
    accessToken: "encrypted",
    workspaceId: "ws",
    zernioAccountId: null,
    zernioConnectionId: null,
    metaLogin: null,
    platformUserId: "123",
  },
  platform: "THREADS",
  caption: "hello",
  media: [],
  operationId: "job",
};
const request = vi.fn();
beforeEach(() => {
  remote.mockReset();
  request.mockReset();
  vi.stubGlobal("fetch", request);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
function replies(...items: unknown[]) {
  for (const item of items) request.mockResolvedValueOnce(Response.json(item));
}
it("publishes Threads text and verifies its author and canonical ID", async () => {
  replies(
    { data: [] },
    { id: "container" },
    { status: "FINISHED" },
    { id: "post" },
    {
      id: "post",
      username: "owner",
      permalink: "https://www.threads.net/@owner/post/ABC",
    },
    { id: "123", username: "owner" },
  );
  const id = await preparePublication(input);
  expect(request.mock.calls[1][1].body.get("media_type")).toBe("TEXT");
  expect(await checkPreparation(input, id)).toBe(true);
  const published = await publishPrepared(input, id);
  expect(request.mock.calls[3][1].body.get("creation_id")).toBe("container");
  expect(
    (await verifyPublication(input, published.remotePostId))?.nativePostId,
  ).toBe("post");
});
it("publishes the Instagram carousel parent after children finish", async () => {
  const image = {
    mimeType: "image/jpeg",
    url: "https://media.example.com/asset.jpg",
  };
  const ig = {
    ...input,
    platform: "INSTAGRAM" as const,
    media: [image, image],
  };
  replies(
    {},
    { id: "c1" },
    { id: "c2" },
    { status_code: "FINISHED" },
    { status_code: "FINISHED" },
    { id: "parent" },
    { id: "published" },
  );
  const id = await preparePublication(ig);
  expect(request.mock.calls[5][1].body.get("children")).toBe("c1,c2");
  await publishPrepared(ig, id);
  expect(request.mock.calls[6][1].body.get("creation_id")).toBe("parent");
});
it("reconciles Zernio scheduled requests by external ID and distinguishes native IDs", async () => {
  const z = {
    ...input,
    account: { ...input.account, provider: "ZERNIO" as const },
    scheduledAt: new Date(Date.now() + 86400000),
    media: [{ mimeType: "image/jpeg", url: "https://cdn.example.com/photo" }],
  };
  const post = {
    _id: "z123",
    externalId: "job",
    status: "published",
    platforms: [
      {
        accountId: { _id: "acct" },
        platform: "threads",
        status: "published",
        platformPostId: "native",
        platformPostUrl: "https://www.threads.com/@a/post/X",
      },
    ],
  };
  remote
    .mockResolvedValueOnce({ post })
    .mockResolvedValueOnce({ posts: [post] })
    .mockResolvedValueOnce({ post });
  expect(await publishPrepared(z, "job")).toEqual({ remotePostId: "z123" });
  expect(remote.mock.calls[0][0]).toMatchObject({
    idempotencyKey: "job",
    body: {
      scheduledFor: z.scheduledAt.toISOString(),
      externalId: "job",
      mediaItems: [{ type: "image", url: z.media[0].url }],
    },
  });
  expect(await resolveUnknownPublication(z, "job")).toEqual({
    remotePostId: "z123",
  });
  expect((await verifyPublication(z, "z123"))?.nativePostId).toBe("native");
  remote.mockResolvedValueOnce({
    post: {
      ...post,
      platforms: [{ ...post.platforms[0], accountId: "foreign" }],
    },
  });
  await expect(verifyPublication(z, "z123")).rejects.toThrow(
    "intended account",
  );
});
it("builds a Reel with a public video URL and waits for processing", async () => {
  const ig = {
    ...input,
    platform: "INSTAGRAM" as const,
    media: [
      {
        mimeType: "video/mp4",
        url: "https://media.example.com/asset.mp4",
      },
    ],
  };
  replies(
    {},
    { id: "video" },
    { status_code: "IN_PROGRESS" },
    { status_code: "FINISHED" },
  );
  const id = await preparePublication(ig);
  expect(request.mock.calls[1][1].body.get("media_type")).toBe("REELS");
  expect(request.mock.calls[1][1].body.get("video_url")).toBe(
    "https://media.example.com/asset.mp4",
  );
  expect(await checkPreparation(ig, id)).toBe(false);
  expect(await checkPreparation(ig, id)).toBe(true);
});
it("sends single Instagram images as feed containers", async () => {
  const ig = {
    ...input,
    platform: "INSTAGRAM" as const,
    media: [
      {
        mimeType: "image/jpeg",
        url: "https://media.example.com/asset.jpg",
      },
    ],
  };
  replies({}, { id: "image" });
  await preparePublication(ig);
  expect(request.mock.calls[1][1].body.has("image_url")).toBe(true);
  expect(request.mock.calls[1][1].body.has("is_carousel_item")).toBe(false);
});
it("requests additional Instagram permission only on the publishing upgrade flow", async () => {
  vi.stubEnv("INSTAGRAM_APP_ID", "app");
  const { getAuthorizationUrl } =
    await vi.importActual<typeof import("@/lib/meta/oauth")>(
      "@/lib/meta/oauth",
    );
  expect(
    new URL(
      getAuthorizationUrl("https://example.test/callback", "state"),
    ).searchParams.get("scope"),
  ).not.toContain("content_publish");
  expect(
    new URL(
      getAuthorizationUrl("https://example.test/callback", "state", true),
    ).searchParams.get("scope"),
  ).toContain("instagram_business_content_publish");
});
it("preserves both legacy and wrapped OAuth grants on reconnect", async () => {
  vi.stubEnv("INSTAGRAM_APP_ID", "app");
  vi.stubEnv("INSTAGRAM_APP_SECRET", "secret");
  const { exchangeCodeForToken } =
    await vi.importActual<typeof import("@/lib/meta/oauth")>(
      "@/lib/meta/oauth",
    );
  replies(
    {
      data: [
        {
          access_token: "access",
          user_id: "1",
          permissions:
            "instagram_business_basic,instagram_business_content_publish",
        },
      ],
    },
    { access_token: "legacy", user_id: "1" },
  );
  expect(
    (await exchangeCodeForToken("code", "callback")).publishingGranted,
  ).toBe(true);
  expect(await exchangeCodeForToken("code", "callback")).toEqual({
    accessToken: "legacy",
    userId: "1",
    publishingGranted: null,
  });
});

it("rejects legacy media keys before calling either provider", async () => {
  for (const provider of ["META", "ZERNIO"] as const) {
    const old = {
      ...input,
      account: { ...input.account, provider },
      media: [{ url: "scheduler/ws/old.jpg", mimeType: "image/jpeg" }],
    };
    await expect(preparePublication(old)).rejects.toThrow("replace its media");
    await expect(publishPrepared(old, "container")).rejects.toThrow("replace its media");
  }
  expect(remote).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});

it("sends Reel covers to Meta and Zernio and keeps Threads covers in the scheduler", async () => {
  const video = { url: "https://cdn.example.com/video.mp4", mimeType: "video/mp4", thumbnailUrl: "https://cdn.example.com/cover.jpg" };
  for (const platform of ["INSTAGRAM", "THREADS"] as const) {
    const post = { ...input, platform, media: [video] };
    replies({}, {id: "container"});
    await preparePublication(post);
    const body = request.mock.calls.at(-1)![1].body;
    expect(body.get("cover_url")).toBe(platform === "INSTAGRAM" ? video.thumbnailUrl : null);
    remote.mockResolvedValueOnce({ postId: "published" });
    await publishPrepared({ ...post, account: { ...post.account, provider: "ZERNIO" } }, "container");
    expect(remote.mock.calls.at(-1)![0].body.mediaItems[0].instagramThumbnail)
      .toBe(platform === "INSTAGRAM" ? video.thumbnailUrl : undefined);
  }
});
