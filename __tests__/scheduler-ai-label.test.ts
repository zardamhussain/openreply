import { createElement, type FunctionComponent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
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

import { AiLabelSwitch, aiLabelNote } from "@/components/posts/ai-label";
import type { Locale, Messages } from "@/lib/i18n/core";
import { I18nProvider } from "@/lib/i18n/provider";
import { getMessages } from "@/lib/i18n";
import { supportsAiLabel } from "@/lib/scheduler/media";
import {
  preparePublication,
  publishPrepared,
  type PublicationInput,
} from "@/lib/scheduler/provider";

const image = { mimeType: "image/jpeg", url: "https://media.example.com/a.jpg" };
const video = {
  mimeType: "video/mp4",
  url: "https://media.example.com/a.mp4",
  thumbnailUrl: "https://media.example.com/a.jpg",
};
function input(overrides: Partial<PublicationInput> = {}): PublicationInput {
  return {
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
    caption: "Launch",
    media: [image],
    operationId: "job",
    ...overrides,
  };
}
const request = vi.fn();
beforeEach(() => {
  remote.mockReset();
  request.mockReset();
  vi.stubGlobal("fetch", request);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** Prepares on the fake Graph API and returns every container request. */
async function containers(post: PublicationInput) {
  request.mockImplementation(async (_url, init) =>
    init.method === "POST"
      ? Response.json({ id: "container" })
      : Response.json({ status: "FINISHED", status_code: "FINISHED" }),
  );
  await preparePublication(post);
  return request.mock.calls
    .filter(([, init]) => init.method === "POST")
    .map(([, init]) => Object.fromEntries(init.body as URLSearchParams));
}
async function zernioBody(post: PublicationInput) {
  remote.mockResolvedValue({ post: { _id: "remote" } });
  await publishPrepared(
    { ...post, account: { ...post.account, provider: "ZERNIO" } },
    "job",
  );
  return remote.mock.calls.at(-1)![0].body;
}

const direct = [
  ["INSTAGRAM", "is_ai_generated", "image", [image]],
  ["INSTAGRAM", "is_ai_generated", "Reel", [video]],
  ["THREADS", "is_made_with_ai", "text", []],
  ["THREADS", "is_made_with_ai", "image", [image]],
  ["THREADS", "is_made_with_ai", "video", [video]],
] as const;

describe("direct Meta connection", () => {
  it.each(direct)("%s sends %s on a %s post", async (platform, key, _type, media) => {
    const [params] = await containers(
      input({ platform, media: [...media], aiGenerated: true }),
    );
    expect(params[key]).toBe("true");
    expect(params[platform === "THREADS" ? "text" : "caption"]).toBe("Launch");
  });

  it.each([
    ["INSTAGRAM", "is_ai_generated"],
    ["THREADS", "is_made_with_ai"],
  ] as const)("%s labels the carousel, never its items", async (platform, key) => {
    const sent = await containers(
      input({ platform, media: [image, image], aiGenerated: true }),
    );
    expect(sent.map((params) => params[key])).toEqual([undefined, undefined, "true"]);
    expect(sent[2].media_type).toBe("CAROUSEL");
  });

  it.each(direct)("%s leaves %s out of a %s post unless chosen", async (platform, _key, _type, media) => {
    const without = await containers(input({ platform, media: [...media] }));
    request.mockClear();
    const off = await containers(input({ platform, media: [...media], aiGenerated: false }));
    expect(off).toEqual(without);
    expect(JSON.stringify(without)).not.toMatch(/ai_generated|made_with_ai/);
  });
});

describe("Zernio connection", () => {
  it.each([
    ["INSTAGRAM", [image], { isAiGenerated: true }],
    ["INSTAGRAM", [video], { isAiGenerated: true }],
    ["INSTAGRAM", [image, image], { isAiGenerated: true }],
    ["THREADS", [], { isAiGenerated: true }],
    ["THREADS", [image, image], { isAiGenerated: true }],
    [
      "YOUTUBE",
      [video],
      { title: "Launch", visibility: "public", madeForKids: false, containsSyntheticMedia: true },
    ],
  ] as const)("%s sends its own field (%#)", async (platform, media, expected) => {
    const body = await zernioBody(input({ platform, media: [...media], aiGenerated: true }));
    expect(body.platforms[0].platformSpecificData).toEqual(expected);
    expect(body.content).toBe("Launch");
  });

  it("keeps the other Instagram options beside the label", async () => {
    const body = await zernioBody(
      input({
        media: [video],
        aiGenerated: true,
        collaborators: ["partner"],
        trialGraduationStrategy: "MANUAL",
      }),
    );
    expect(body.platforms[0].platformSpecificData).toEqual({
      isAiGenerated: true,
      collaborators: ["partner"],
      trialParams: { graduationStrategy: "MANUAL" },
    });
  });

  it.each(["INSTAGRAM", "THREADS"] as const)("%s sends no options unless chosen", async (platform) => {
    for (const aiGenerated of [undefined, false]) {
      const body = await zernioBody(input({ platform, aiGenerated }));
      expect(body.platforms[0]).toEqual({
        platform: platform.toLowerCase(),
        accountId: "acct",
      });
    }
  });

  it("keeps a YouTube-only disclosure on posts without the new choice", async () => {
    const body = await zernioBody(
      input({ platform: "YOUTUBE", media: [video], video: { syntheticMedia: true } }),
    );
    expect(body.platforms[0].platformSpecificData.containsSyntheticMedia).toBe(true);
  });
});

describe("destinations without an AI label", () => {
  it("knows which destinations support one", () => {
    for (const platform of ["INSTAGRAM", "THREADS"])
      for (const provider of ["META", "ZERNIO"])
        expect(supportsAiLabel(platform, provider)).toBe(true);
    expect(supportsAiLabel("YOUTUBE", "ZERNIO")).toBe(true);
    expect(supportsAiLabel("YOUTUBE", "META")).toBe(false);
    expect(supportsAiLabel("TIKTOK", "ZERNIO")).toBe(false);
  });

  it("says so instead of dropping the choice silently", () => {
    expect(aiLabelNote("YOUTUBE", "META")).toBe(
      "Not available here. This post publishes without an AI label.",
    );
  });
});

describe("AI-generated content switch", () => {
  const accounts = [
    { id: "1", username: "ig", platform: "INSTAGRAM", provider: "META" },
    { id: "2", username: "yt", platform: "YOUTUBE", provider: "ZERNIO" },
    { id: "3", username: "other", platform: "YOUTUBE", provider: "META" },
  ];
  const render = (checked: boolean, locale: Locale = "en") =>
    renderToStaticMarkup(
      createElement(
        // The type requires `children`; createElement takes it as an argument.
        I18nProvider as FunctionComponent<{ locale: Locale; messages?: Messages }>,
        { locale, messages: getMessages(locale) },
        createElement(AiLabelSwitch, { checked, onChange: () => {}, accounts }),
      ),
    );

  it("is a described switch and lists nothing while off", () => {
    const html = render(false);
    expect(html).toMatch(/<input[^>]*role="switch"[^>]*aria-describedby="ai-label-help"/);
    expect(html).not.toContain('checked=""');
    expect(html).not.toContain("<li");
  });

  it("names what each selected destination does while on", () => {
    const html = render(true);
    expect(html).toContain('checked=""');
    const rows = [...html.matchAll(/<li.*?<\/li>/g)].map((m) => m[0]);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toContain("AI label requested");
    expect(rows[1]).toContain("altered or synthetic content disclosure");
    expect(rows[2]).toContain("publishes without an AI label");
    expect(rows[2]).toContain("text-warning");
  });

  it.each(["ru", "zh-TW", "pt-BR"] as const)("is translated to %s", (locale) => {
    expect(render(true, locale)).not.toMatch(/AI-generated content|AI label requested|Not available here/);
  });
});
