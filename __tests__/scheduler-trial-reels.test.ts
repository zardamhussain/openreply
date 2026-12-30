import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
  type PublicationInput,
} from "@/lib/scheduler/provider";

const videoMedia = [
  {
    mimeType: "video/mp4",
    url: "https://media.example.com/reel.mp4",
    thumbnailUrl: "https://media.example.com/thumb.jpg",
  },
];

const baseInput: PublicationInput = {
  account: {
    provider: "META",
    accessToken: "encrypted",
    workspaceId: "ws",
    zernioAccountId: null,
    zernioConnectionId: null,
    metaLogin: null,
    platformUserId: "123",
  },
  platform: "INSTAGRAM",
  caption: "Trial reel launch",
  media: videoMedia,
  operationId: "job-trial",
};

const request = vi.fn();

beforeEach(() => {
  remote.mockReset();
  request.mockReset();
  vi.stubGlobal("fetch", request);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Instagram Trial Reels publishing", () => {
  it("sends trial_params on Meta Graph API Reel container creation", async () => {
    request
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValueOnce(Response.json({ id: "container_trial_1" }));

    const id = await preparePublication({
      ...baseInput,
      trialGraduationStrategy: "SS_PERFORMANCE",
    });

    expect(id).toBe("container_trial_1");
    expect(request.mock.calls[1][1].body.get("media_type")).toBe("REELS");
    expect(request.mock.calls[1][1].body.get("trial_params")).toBe(
      JSON.stringify({ graduation_strategy: "SS_PERFORMANCE" }),
    );
  });

  it("omits trial_params on Meta Graph API image posts", async () => {
    request
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValueOnce(Response.json({ id: "container_img_1" }));

    await preparePublication({
      ...baseInput,
      media: [{ mimeType: "image/jpeg", url: "https://media.example.com/p.jpg" }],
      trialGraduationStrategy: "MANUAL",
    });

    expect(request.mock.calls[1][1].body.get("trial_params")).toBeNull();
  });

  it("sends trialParams in Zernio platformSpecificData for Instagram Reels", async () => {
    remote.mockResolvedValueOnce({ post: { _id: "z_trial_1" } });

    const result = await publishPrepared(
      {
        ...baseInput,
        account: { ...baseInput.account, provider: "ZERNIO" },
        trialGraduationStrategy: "MANUAL",
      },
      "job-trial",
    );

    expect(result.remotePostId).toBe("z_trial_1");
    expect(remote).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "/posts",
        method: "POST",
        body: expect.objectContaining({
          platforms: [
            expect.objectContaining({
              platform: "instagram",
              accountId: "acct",
              platformSpecificData: {
                trialParams: { graduationStrategy: "MANUAL" },
              },
            }),
          ],
        }),
      }),
    );
  });

  it("merges trialParams and collaborators in Zernio platformSpecificData", async () => {
    remote.mockResolvedValueOnce({ post: { _id: "z_trial_collab" } });

    await publishPrepared(
      {
        ...baseInput,
        account: { ...baseInput.account, provider: "ZERNIO" },
        collaborators: ["partner_brand"],
        trialGraduationStrategy: "SS_PERFORMANCE",
      },
      "job-trial",
    );

    expect(remote).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({
          platforms: [
            expect.objectContaining({
              platformSpecificData: {
                collaborators: ["partner_brand"],
                trialParams: { graduationStrategy: "SS_PERFORMANCE" },
              },
            }),
          ],
        }),
      }),
    );
  });

  it("omits trialParams in Zernio platformSpecificData for image posts", async () => {
    remote.mockResolvedValueOnce({ post: { _id: "z_img_1" } });

    await publishPrepared(
      {
        ...baseInput,
        account: { ...baseInput.account, provider: "ZERNIO" },
        media: [{ mimeType: "image/jpeg", url: "https://media.example.com/p.jpg" }],
        trialGraduationStrategy: "MANUAL",
      },
      "job-trial",
    );

    const sentBody = remote.mock.calls[0][0].body;
    expect(sentBody.platforms[0].platformSpecificData).toBeUndefined();
  });
});
