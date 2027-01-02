import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { openTestDatabase } from "./helpers/test-database";

const state = vi.hoisted(() => ({
  db: undefined as unknown as import("../app/generated/prisma/client").PrismaClient,
}));
vi.mock("@/lib/db/client", () => ({ get prisma() { return state.db; } }));
vi.mock("@/lib/auth", () => ({
  getCurrentWorkspaceId: async () => "w1",
  getCurrentUserId: async () => "owner",
}));

import { GET } from "../app/api/dashboard/stats/route";

const databaseUrl = process.env.TEST_DATABASE_URL;
let close: () => Promise<void>;
let next = 0;

async function delivery(createdAt: string, status: "SENT" | "FAILED" | "SKIPPED_DEDUP" = "SENT", account = "a1") {
  const id = `d${next++}`;
  const workspaceId = account === "b1" ? "w2" : "w1";
  await state.db.deliveryLog.create({
    data: { id, workspaceId, automationId: `auto-${account}`, socialAccountId: account, commenterId: id, commentText: id, commentId: id, status, createdAt: new Date(createdAt) },
  });
}
async function click(createdAt: string, recipientHash: string) {
  await state.db.linkClick.create({
    data: { workspaceId: "w1", automationId: "auto-a1", socialAccountId: "a1", trackedLinkId: "link", recipientHash, createdAt: new Date(createdAt) },
  });
}
async function stats(query: string) {
  const response = await GET(new NextRequest(`https://open.example/api/dashboard/stats?${query}`));
  return { status: response.status, ...(await response.json()) };
}

describe.skipIf(!databaseUrl)("campaign numbers for a date range", () => {
  beforeAll(async () => {
    const opened = await openTestDatabase(databaseUrl!, "stats");
    state.db = opened.db;
    close = opened.close;
    await state.db.user.create({ data: { id: "owner", email: "stats@example.test" } });
    for (const [workspaceId, accounts] of [["w1", ["a1", "a2"]], ["w2", ["b1"]]] as const) {
      await state.db.workspace.create({ data: { id: workspaceId, name: workspaceId, ownerId: "owner" } });
      for (const id of accounts) {
        await state.db.socialAccount.create({ data: { id, workspaceId, platformUserId: id, username: id, accessToken: "" } });
        await state.db.automation.create({
          data: { id: `auto-${id}`, workspaceId, socialAccountId: id, name: id, keywords: ["x"], dmMessage: "hi" },
        });
      }
    }
    await state.db.trackedLink.create({ data: { id: "link", workspaceId: "w1", automationId: "auto-a1", slug: "s", destinationUrl: "https://example.test" } });

    // 1 December in India runs from 30 Nov 18:30 UTC to 1 Dec 18:30 UTC.
    await delivery("2026-11-30T18:29:59.999Z");
    await delivery("2026-11-30T18:30:00Z");
    await delivery("2026-12-01T18:29:59.999Z");
    await delivery("2026-12-01T18:30:00Z");
    await delivery("2026-12-01T10:00:00Z", "FAILED");
    await delivery("2026-12-01T10:00:00Z", "SKIPPED_DEDUP");
    await delivery("2026-12-01T10:00:00Z", "SENT", "a2");
    await delivery("2026-12-01T10:00:00Z", "SENT", "b1");
    await click("2026-11-30T18:29:59Z", "ana");
    await click("2026-12-01T10:00:00Z", "ana");
    await click("2026-12-01T11:00:00Z", "ana");
    await click("2026-12-01T18:30:00Z", "ben");
  }, 60_000);
  afterAll(() => close?.());

  it("counts one local day, to the millisecond, by the hour", async () => {
    const { data } = await stats("from=2026-12-01&to=2026-12-01&tz=Asia/Kolkata&socialAccountId=a1");
    expect(data).toMatchObject({ dmsSent: 2, dmsFailed: 1, dmsSkipped: 1, clicks: 1, ctr: 50, chart: { unit: "hour" } });
    expect(data.chart.bars).toHaveLength(24);
    expect(data.chart.bars[0]).toEqual({ start: "2026-11-30T18:30:00.000Z", count: 1 });
    expect(data.chart.bars[23].count).toBe(1);
    expect(data.recentLogs).toHaveLength(4);
  });

  it("gives a different answer for the same day elsewhere", async () => {
    const { data } = await stats("from=2026-12-01&to=2026-12-01&tz=UTC&socialAccountId=a1");
    expect(data).toMatchObject({ dmsSent: 2, clicks: 2 });
    expect(data.chart.bars[18].count).toBe(2);
  });

  it("adds up over days and accounts without other workspaces", async () => {
    const { data } = await stats("from=2026-11-30&to=2026-12-02&tz=Asia/Calcutta");
    expect(data).toMatchObject({ dmsSent: 5, clicks: 2 });
    expect(data.chart.bars.map((bar: { count: number }) => bar.count)).toEqual([1, 3, 1]);
  });

  it("covers everything for all time, starting at the first delivery", async () => {
    const { data } = await stats("to=2026-12-02&tz=Asia/Kolkata");
    expect(data).toMatchObject({ dmsSent: 5, chart: { unit: "day" } });
    expect(data.chart.bars).toHaveLength(3);
  });

  it("answers an empty period without inventing a click rate", async () => {
    const { data } = await stats("from=2026-06-01&to=2026-06-30&tz=Asia/Kolkata");
    expect(data).toMatchObject({ dmsSent: 0, dmsFailed: 0, clicks: 0, ctr: null, recentLogs: [], activeAutomations: 2, contactsCount: 7 });
    expect(data.chart.bars).toHaveLength(30);
    expect((await stats("from=2026-06-31")).status).toBe(400);
  });
});
