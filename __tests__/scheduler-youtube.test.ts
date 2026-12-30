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
  publishPrepared,
  verifyPublication,
  type PublicationInput,
} from "@/lib/scheduler/provider";
import {
  validatePublicationContent,
  youtubeTitle,
  youtubeVisibility,
  YOUTUBE_TITLE_LIMIT,
} from "@/lib/scheduler/media";

const video = {
  url: "https://cdn.example.com/short.mp4",
  mimeType: "video/mp4",
  thumbnailUrl: "https://cdn.example.com/cover.jpg",
};

function youtubeInput(overrides: Partial<PublicationInput> = {}): PublicationInput {
  return {
    account: {
      provider: "ZERNIO",
      accessToken: "",
      workspaceId: "ws",
      zernioAccountId: "acct",
      zernioConnectionId: "zc",
      metaLogin: null,
      platformUserId: "channel",
    },
    platform: "YOUTUBE",
    caption: "Build a REST API from scratch\n\nLonger description body.",
    media: [video],
    operationId: "job",
    video: { title: "Build a REST API", visibility: "public", categoryId: "27" },
    ...overrides,
  };
}

beforeEach(() => remote.mockReset());
afterEach(() => vi.unstubAllGlobals());

it("publishes a YouTube video with the title, visibility, category and custom cover", async () => {
  remote
    .mockResolvedValueOnce({
      accounts: [{ accountId: "acct", platform: "youtube", canPost: true }],
    })
    .mockResolvedValueOnce({ postId: "published" });

  const input = youtubeInput();
  await preparePublication(input);
  await publishPrepared(input, "container");
  const call = remote.mock.calls.at(-1)![0];

  expect(call.path).toBe("/posts");
  expect(call.body.platforms).toEqual([
    {
      platform: "youtube",
      accountId: "acct",
      platformSpecificData: {
        title: "Build a REST API",
        visibility: "public",
        categoryId: "27",
        // Always sent: YouTube may block views when it is never set.
        madeForKids: false,
      },
    },
  ]);
  expect(call.body.mediaItems).toEqual([
    {
      type: "video",
      url: video.url,
      thumbnail: video.thumbnailUrl,
    },
  ]);
  // The whole description is the caption; YouTube reads its own title field.
  expect(call.body.content).toBe(input.caption);
  expect(call.body.publishNow).toBe(true);
});

it("falls back to the description's first line for the title", async () => {
  const input = youtubeInput({ video: { title: "  " } });
  remote.mockResolvedValueOnce({ postId: "published" });
  await publishPrepared(input, "container");
  const platform = remote.mock.calls.at(-1)![0].body.platforms[0];

  expect(platform.platformSpecificData.title).toBe(
    "Build a REST API from scratch",
  );
  expect(platform.platformSpecificData.visibility).toBe("public");
  expect(platform.platformSpecificData.categoryId).toBeUndefined();
});

it("keeps the chosen visibility and omits a cover when the video has none", async () => {
  const input = youtubeInput({
    video: { visibility: "private" },
    media: [{ url: video.url, mimeType: "video/mp4" }],
  });
  remote.mockResolvedValueOnce({ postId: "published" });
  await publishPrepared(input, "container");
  const body = remote.mock.calls.at(-1)![0].body;

  expect(body.mediaItems[0]).toEqual({ type: "video", url: video.url });
  expect(body.platforms[0].platformSpecificData.visibility).toBe("private");
});

it("leaves Instagram and Threads bodies free of YouTube fields", async () => {
  remote.mockResolvedValueOnce({ postId: "published" });
  const input = youtubeInput({
    platform: "INSTAGRAM",
    media: [video],
    video: undefined,
  });
  await publishPrepared(input, "container");
  const body = remote.mock.calls.at(-1)![0].body;

  expect(body.platforms).toEqual([{ platform: "instagram", accountId: "acct" }]);
  expect(body.mediaItems[0]).toEqual({
    type: "video",
    url: video.url,
    instagramThumbnail: video.thumbnailUrl,
  });
});

it("refuses a YouTube post that is not a single MP4", () => {
  const image = { mimeType: "image/jpeg" };
  expect(() => validatePublicationContent("YOUTUBE", "text", [image], "ZERNIO", { videoTitle: "T" })).toThrow(
    "exactly one MP4 video",
  );
  expect(() =>
    validatePublicationContent("YOUTUBE", "text", [video, video], "ZERNIO", { videoTitle: "T" }),
  ).toThrow("exactly one MP4 video");
  expect(() =>
    validatePublicationContent("YOUTUBE", "text", [video], "META", { videoTitle: "T" }),
  ).toThrow("through Zernio");
  expect(() =>
    validatePublicationContent("YOUTUBE", "x".repeat(5001), [video], "ZERNIO", {
      videoTitle: "T",
    }),
  ).toThrow("5,000");
  expect(
    validatePublicationContent("YOUTUBE", "description", [video], "ZERNIO", {}),
  ).toBeUndefined();
});

it("trims the title to YouTube's limit and treats a missing title as an error", () => {
  expect(youtubeTitle("  Padded  ", "description")).toBe("Padded");
  expect([...youtubeTitle("x".repeat(300), "")].length).toBe(YOUTUBE_TITLE_LIMIT);
  expect(() => youtubeTitle("", "   ")).toThrow("title");
});

it("normalizes visibility to a value YouTube accepts", () => {
  expect(youtubeVisibility("unlisted")).toBe("unlisted");
  expect(youtubeVisibility("private")).toBe("private");
  expect(youtubeVisibility("bogus")).toBe("public");
  expect(youtubeVisibility(null)).toBe("public");
});

it("sends the Zernio post and reads back its URL", async () => {
  remote.mockResolvedValueOnce({ postId: "remote_1" });
  const result = await publishPrepared(youtubeInput(), "container");
  expect(result).toEqual({ remotePostId: "remote_1" });
});

it("accepts the YouTube permalink Zernio returns and rejects other hosts", async () => {
  const { verifyPublication } = await import("@/lib/scheduler/provider");
  const published = (platformPostUrl: string) => ({
    post: {
      _id: "remote",
      externalId: "job",
      status: "published",
      platforms: [
        {
          platform: "youtube",
          accountId: "acct",
          status: "published",
          platformPostId: "abc123",
          platformPostUrl,
        },
      ],
    },
  });

  remote.mockResolvedValueOnce(published("https://www.youtube.com/shorts/abc123"));
  expect((await verifyPublication(youtubeInput(), "remote"))?.nativePostId).toBe("abc123");
  remote.mockResolvedValueOnce(published("https://youtu.be/abc123"));
  expect((await verifyPublication(youtubeInput(), "remote"))?.permalink).toBe(
    "https://youtu.be/abc123",
  );
  remote.mockResolvedValueOnce(published("https://evil.example.com/abc123"));
  await expect(verifyPublication(youtubeInput(), "remote")).rejects.toThrow(
    "invalid post permalink",
  );
});

it("accepts a YouTube permalink and refuses a foreign host", async () => {
  const published = {
    _id: "remote_1",
    status: "published",
    externalId: "job",
    platforms: [
      {
        platform: "youtube",
        accountId: "acct",
        status: "published",
        platformPostId: "dQw4w9WgXcQ",
        platformPostUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      },
    ],
  };
  remote.mockResolvedValueOnce({ post: published });
  await expect(verifyPublication(youtubeInput(), "remote_1")).resolves.toEqual({
    nativePostId: "dQw4w9WgXcQ",
    permalink: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
  });

  remote.mockResolvedValueOnce({
    post: {
      ...published,
      platforms: [
        {
          ...published.platforms[0],
          platformPostUrl: "https://www.youtube.com.evil.test/watch?v=1",
        },
      ],
    },
  });
  await expect(verifyPublication(youtubeInput(), "remote_1")).rejects.toThrow(
    "invalid post permalink",
  );
});

it("sends the kids and synthetic-media declarations only when chosen", async () => {
  remote.mockResolvedValueOnce({ postId: "published" });
  await publishPrepared(
    youtubeInput({
      video: {
        title: "T",
        madeForKids: true,
        syntheticMedia: true,
      },
    }),
    "container",
  );
  expect(remote.mock.calls.at(-1)![0].body.platforms[0].platformSpecificData).toEqual({
    title: "T",
    visibility: "public",
    madeForKids: true,
    containsSyntheticMedia: true,
  });

  remote.mockResolvedValueOnce({ postId: "published" });
  await publishPrepared(youtubeInput({ video: { title: "T", syntheticMedia: false } }), "container");
  expect(
    remote.mock.calls.at(-1)![0].body.platforms[0].platformSpecificData,
  ).not.toHaveProperty("containsSyntheticMedia");
});
