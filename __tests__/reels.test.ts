import { expect, it, vi } from "vitest";
import { POST } from "@/app/api/internal/reels/route";
import { shortcode, sweepReels } from "@/lib/polling/reels";
import type { ReelBinding, ReelTracker } from "@/app/generated/prisma/client";

const db = vi.hoisted(() => ({
  $queryRaw: vi.fn(),
  socialAccount: { findFirst: vi.fn() },
  reelTracker: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
    findMany: vi.fn(),
    deleteMany: vi.fn(),
    updateMany: vi.fn(),
    update: vi.fn(),
  },
  reelBinding: {
    upsert: vi.fn(),
    findFirst: vi.fn(),
    deleteMany: vi.fn(),
  },
}));
vi.mock("@/lib/db/client", () => ({ prisma: db }));
vi.mock("@/lib/meta/oauth", () => ({ decryptToken: () => "fake" }));
const variants = ["www.instagram.com", "instagram.com"].flatMap((host) =>
  ["p", "reel", "reels"].flatMap((path) =>
    ["", "/"].map((end) => `https://${host}/${path}/Ab_1${end}`),
  ),
);
it("matches only exact post and Reel URLs and preserves case", () => {
  for (const url of variants) {
    expect(shortcode(url)).toBe("Ab_1");
    expect(shortcode(url + "?igsh=x%3D&utm_source=share#comments")).toBe("Ab_1");
  }
  expect(shortcode("https://instagram.com/p/ab-1")).toBe("ab-1");
  for (const url of [
    "http://instagram.com/p/X",
    "https://instagram.com.bad/p/X",
    "https://instagram.com@bad.test/reels/X",
    "https://instagram.com/p/",
    "https://instagram.com/share/reel/X",
    "https://instagram.com/reels/X/other",
    "https://instagram.com/p/X%2FY",
    "https://instagram.com/p/" + "X".repeat(65),
  ]) expect(shortcode(url)).toBeUndefined();
});

it("authenticates, resolves owned posts and Reels, handles partial insights and serves worker snapshots without provider calls", async () => {
  const binding = "10000000-0000-4000-8000-000000000000";
  for (const [name, value] of Object.entries({
    REEL_API_SECRET: "token",
    REEL_WORKSPACE_ID: "workspace",
  }))
    vi.stubEnv(name, value);
  const url = "https://www.instagram.com/p/Ab_1/?igsh=private";
  const call = (action: string, target = url, key = "token") =>
    POST(
      new Request("https://api.test", {
        method: "POST",
        headers: { Authorization: "Bearer " + key },
        body: JSON.stringify({
          binding,
          media: "episode",
          action,
          url: target,
        }),
      }),
    );
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  try {
    expect((await call("link", url, "wrong")).status).toBe(401);
    expect(
      (await call("link", "https://instagram.com.bad/reel/Ab_1/")).status,
    ).toBe(400);
    expect(fetcher).not.toHaveBeenCalled();
    const match = { account: "ig", post: "123" };
    // The dashboard may have been closed for hours. Its saved permalink
    // identifies one candidate, which must still pass live verification.
    const fetchedAt = new Date(Date.now() - 3 * 60 * 60_000);
    db.$queryRaw.mockImplementation((_sql, ...args) => {
      const cutoff = args.find((arg) => arg instanceof Date);
      return cutoff && fetchedAt <= cutoff ? [] : [match];
    });
    db.socialAccount.findFirst.mockResolvedValue({
      id: "ig",
      provider: "META",
      accessToken: "cipher",
    });
    const media = (permalink = "https://instagram.com/reels/Ab_1/", type = "REELS") =>
      Response.json({
        data: [
          {
            id: "123",
            media_product_type: type,
            permalink,
            like_count: 0,
            comments_count: 2,
          },
        ],
      });
    vi.stubEnv("REEL_WORKSPACE_ID", "");
    expect((await call("link")).status).toBe(401);
    expect(db.$queryRaw).not.toHaveBeenCalled();
    vi.stubEnv("REEL_WORKSPACE_ID", "workspace");
    for (const candidates of [
      [],
      [match, { ...match, account: "ambiguous" }],
    ]) {
      db.$queryRaw.mockResolvedValueOnce(candidates);
      const unverified = await call("link");
      expect(unverified.status).toBe(422);
      expect((await unverified.json()).error).toContain("Could not verify");
    }
    expect(db.$queryRaw.mock.calls[0].slice(1)).toEqual([
      "workspace",
      expect.arrayContaining(["FEED", "REELS", "IMAGE", "VIDEO", "CAROUSEL_ALBUM"]),
      expect.arrayContaining(variants),
    ]);
    expect(db.socialAccount.findFirst).not.toHaveBeenCalled();
    fetcher.mockResolvedValueOnce(Response.json({ data: [] }));
    expect((await call("link", "https://www.instagram.com/reels/Ab_1")).status).toBe(422);
    expect(db.reelBinding.upsert).not.toHaveBeenCalled();
    fetcher.mockClear();
    db.socialAccount.findFirst.mockResolvedValueOnce(null);
    const disconnected = await call("link");
    expect(disconnected.status).toBe(404);
    expect(await disconnected.json()).toEqual({
      error: "This Instagram account is not connected to OpenReply.",
    });
    db.socialAccount.findFirst.mockResolvedValueOnce({
      id: "ig",
      provider: "META",
      accessToken: "cipher",
      tokenExpiresAt: new Date(0),
    });
    expect((await call("link")).status).toBe(403);
    expect(fetcher).not.toHaveBeenCalled();
    fetcher.mockRejectedValueOnce(new Error("private failure"));
    const failure = await call("link");
    expect(failure.status).toBe(502);
    expect(await failure.text()).not.toContain("private");
    fetcher.mockResolvedValueOnce(Response.json({ error: { code: 10 } }));
    expect((await call("link")).status).toBe(403);
    db.$queryRaw.mockResolvedValueOnce([{ ...match, post: "wrong" }]);
    fetcher.mockResolvedValueOnce(media());
    expect((await call("link")).status).toBe(422);
    fetcher.mockResolvedValueOnce(media("https://instagram.com/p/ab_1/"));
    expect((await call("link")).status).toBe(422);
    fetcher.mockResolvedValueOnce(media(url, "STORY"));
    expect((await call("link")).status).toBe(422);
    expect(db.reelBinding.upsert).not.toHaveBeenCalled();
    for (const [query] of db.socialAccount.findFirst.mock.calls)
      expect(query.where).toEqual({
        id: "ig",
        platform: "INSTAGRAM",
        workspaceId: "workspace",
      });
    fetcher
      .mockResolvedValueOnce(media())
      .mockResolvedValueOnce(Response.json({ error: { code: 10 } }));
    db.reelTracker.upsert.mockImplementation(({ create }) => ({
      ...create,
      revision: 1,
    }));
    const result = await (await call("link")).json();
    expect(result).toMatchObject({
      account: "ig",
      post: "123",
      code: "Ab_1",
      binding,
      counts: {
        views: null,
        likes: 0,
        comments: 2,
        shares: null,
        saves: null,
        reposts: null,
      },
      error: expect.stringContaining("permission"),
    });
    expect(JSON.stringify(result)).not.toContain("private");
    const t: ReelTracker = db.reelTracker.upsert.mock.results[0].value;
    const b: ReelBinding = db.reelBinding.upsert.mock.calls[0][0].create;
    db.reelTracker.findUnique.mockResolvedValue(t);
    for (const mismatch of [{ account: "other" }, { post: "456" }]) {
      db.reelTracker.findUnique.mockResolvedValueOnce({ ...t, ...mismatch });
      fetcher.mockResolvedValueOnce(media());
      expect((await call("link")).status).toBe(422);
    }
    fetcher.mockResolvedValueOnce(Response.json({ error: { code: 190 } }));
    expect((await call("link")).status).toBe(403);
    expect(db.reelBinding.upsert).toHaveBeenCalledTimes(1);
    fetcher.mockResolvedValueOnce(media(url, "FEED"));
    expect(await (await call("link", "https://instagram.com/reel/Ab_1")).json()).toEqual(result);
    expect(db.reelTracker.upsert).toHaveBeenCalledTimes(1);
    expect(db.reelBinding.upsert).toHaveBeenLastCalledWith({
      where: { id: binding, code: "Ab_1", media: "episode" },
      create: b,
      update: {},
    });
    fetcher.mockClear();
    expect((await call("read", url, "wrong")).status).toBe(401);
    expect((await call("read")).status).toBe(404);
    db.reelBinding.findFirst.mockResolvedValue({ ...b, tracker: t });
    db.socialAccount.findFirst.mockResolvedValueOnce(null);
    expect((await call("read")).status).toBe(404);
    expect(await (await call("read", "https://instagram.com/reels/Ab_1/")).json()).toEqual(result);
    expect(db.reelBinding.findFirst).toHaveBeenCalledWith({
      where: { id: binding, code: "Ab_1", media: "episode" },
      include: { tracker: true },
    });
    expect(fetcher).not.toHaveBeenCalled();
    db.reelTracker.updateMany.mockResolvedValue({ count: 1 });
    db.reelTracker.update.mockImplementation(({ data }) => ({
      ...t,
      ...data,
      revision: 2,
    }));
    fetcher
      .mockResolvedValueOnce(media())
      .mockResolvedValueOnce(Response.json({ error: { code: 100 } }))
      .mockResolvedValueOnce(
        Response.json({
          data: [
            { name: "views", values: [{ value: 42 }] },
            { name: "saved", values: [] },
          ],
        }),
      );
    const updated = await (await call("refresh")).json();
    expect(updated).toMatchObject({
      revision: 2,
      counts: { views: 42, saves: null },
    });
    const refreshed = db.reelTracker.update.mock.results[0].value;
    db.reelTracker.findMany.mockResolvedValue([refreshed]);
    db.reelTracker.update.mockImplementation(({ data }) => ({
      ...refreshed,
      ...data,
      revision: 3,
    }));
    fetcher
      .mockResolvedValueOnce(media())
      .mockResolvedValueOnce(
        Response.json({ data: [{ name: "views", values: [{ value: 53 }] }] }),
      );
    await sweepReels();
    db.reelBinding.findFirst.mockResolvedValue({
      ...b,
      tracker: db.reelTracker.update.mock.results[1].value,
    });
    fetcher.mockClear();
    expect(await (await call("read")).json()).toMatchObject({
      revision: 3,
      counts: { views: 53 },
    });
    expect(fetcher).not.toHaveBeenCalled();
    expect((await call("unlink")).status).toBe(204);
    expect(db.reelTracker.deleteMany).toHaveBeenCalledWith({
      where: { id: "Ab_1", links: { none: {} } },
    });
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});
