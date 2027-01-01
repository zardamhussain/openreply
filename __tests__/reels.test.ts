import { expect, it, vi } from "vitest";
import { POST } from "@/app/api/internal/reels/route";
import { sweepReels } from "@/lib/polling/reels";
import type { ReelBinding, ReelTracker } from "@/app/generated/prisma/client";

const db = vi.hoisted(() => ({
  socialAccount: { findMany: vi.fn(), findFirst: vi.fn() },
  reelTracker: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
    findMany: vi.fn(),
    deleteMany: vi.fn(),
    updateMany: vi.fn(),
    update: vi.fn(),
  },
  reelBinding: {
    create: vi.fn(),
    findFirst: vi.fn(),
    deleteMany: vi.fn(),
  },
}));
vi.mock("@/lib/db/client", () => ({ prisma: db }));
vi.mock("@/lib/meta/oauth", () => ({ decryptToken: () => "fake" }));
it("authenticates, resolves owned Reels, handles partial insights and serves worker snapshots without provider calls", async () => {
  const binding = "10000000-0000-4000-8000-000000000000";
  for (const [name, value] of Object.entries({
    REEL_API_SECRET: "token",
    REEL_WORKSPACE_ID: "workspace",
  }))
    vi.stubEnv(name, value);
  const url = "https://www.instagram.com/reel/Ab_1/?igsh=private";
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
    db.socialAccount.findMany.mockResolvedValue([
      { id: "ig", provider: "META", accessToken: "cipher" },
    ]);
    const media = () =>
      Response.json({
        data: [
          {
            id: "123",
            media_product_type: "REELS",
            permalink: url,
            like_count: 0,
            comments_count: 2,
          },
        ],
      });
    fetcher.mockResolvedValueOnce(media());
    expect(
      (await call("link", "https://instagram.com/reel/Unknown/")).status,
    ).toBe(404);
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
    const b: ReelBinding = db.reelBinding.create.mock.calls[0][0].data;
    db.reelTracker.findUnique.mockResolvedValue(t);
    fetcher.mockClear();
    expect((await call("read", url, "wrong")).status).toBe(401);
    expect((await call("read")).status).toBe(404);
    db.reelBinding.findFirst.mockResolvedValue({ ...b, tracker: t });
    expect(await (await call("read")).json()).toEqual(result);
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
