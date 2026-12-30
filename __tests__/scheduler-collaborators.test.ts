import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeInstagramCollaborators } from "@/lib/scheduler/media";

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
  caption: "Collab launch",
  media: [{ mimeType: "image/jpeg", url: "https://media.example.com/post.jpg" }],
  operationId: "job-collab",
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

describe("normalizeInstagramCollaborators", () => {
  it("strips @, lowercases, trims, and deduplicates usernames", () => {
    expect(
      normalizeInstagramCollaborators([
        " @PhotoGPT_Official ",
        "partner.brand",
        "photogpt_official",
        "",
      ]),
    ).toEqual(["photogpt_official", "partner.brand"]);
  });

  it("rejects more than 3 collaborators", () => {
    expect(() =>
      normalizeInstagramCollaborators(["one", "two", "three", "four"]),
    ).toThrow(/up to 3/i);
  });

  it("rejects invalid Instagram usernames", () => {
    expect(() =>
      normalizeInstagramCollaborators(["bad user name"]),
    ).toThrow(/invalid instagram collaborator/i);
  });
});

describe("Instagram collaborator publishing", () => {
  it("sends collaborators as a JSON array on Meta Graph API container creation", async () => {
    request
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValueOnce(Response.json({ id: "container_1" }));

    const id = await preparePublication({
      ...baseInput,
      collaborators: ["partner_brand", "creator_two"],
    });

    expect(id).toBe("container_1");
    expect(request.mock.calls[1][1].body.get("collaborators")).toBe(
      JSON.stringify(["partner_brand", "creator_two"]),
    );
  });

  it("attaches collaborators only to the Instagram carousel parent, not children", async () => {
    const img = {
      mimeType: "image/jpeg",
      url: "https://media.example.com/slide.jpg",
    };
    request
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValueOnce(Response.json({ id: "c1" }))
      .mockResolvedValueOnce(Response.json({ id: "c2" }))
      .mockResolvedValueOnce(Response.json({ status_code: "FINISHED" }))
      .mockResolvedValueOnce(Response.json({ status_code: "FINISHED" }))
      .mockResolvedValueOnce(Response.json({ id: "parent" }));

    await preparePublication({
      ...baseInput,
      media: [img, img],
      collaborators: ["partner_brand"],
    });

    expect(request.mock.calls[1][1].body.get("collaborators")).toBeNull();
    expect(request.mock.calls[2][1].body.get("collaborators")).toBeNull();
    expect(request.mock.calls[5][1].body.get("collaborators")).toBe(
      JSON.stringify(["partner_brand"]),
    );
  });

  it("sends collaborators in Zernio platformSpecificData for Instagram posts", async () => {
    remote.mockResolvedValueOnce({ post: { _id: "z_collab_1" } });

    const result = await publishPrepared(
      {
        ...baseInput,
        account: { ...baseInput.account, provider: "ZERNIO" },
        collaborators: ["partner_brand", "creator_two"],
      },
      "job-collab",
    );

    expect(result.remotePostId).toBe("z_collab_1");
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
                collaborators: ["partner_brand", "creator_two"],
              },
            }),
          ],
        }),
      }),
    );
  });
});
