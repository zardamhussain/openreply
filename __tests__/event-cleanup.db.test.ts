import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/app/generated/prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ db: undefined as unknown as PrismaClient }));
vi.mock("@/lib/db/client", () => ({
  get prisma() {
    return state.db;
  },
}));
import { deleteOldEvents } from "@/lib/ops/event-cleanup";
import { adMediaFor } from "@/lib/polling/comment-reconciler";

const url = process.env.TEST_DATABASE_URL;
const schema = "cleanup_test_" + randomUUID().replaceAll("-", "");
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);
let sql: Client;

describe.skipIf(!url)("event log queries on Postgres", () => {
  beforeAll(async () => {
    sql = new Client({ connectionString: url });
    await sql.connect();
    await sql.query(`CREATE SCHEMA "${schema}"`);
    await sql.query(`SET search_path TO "${schema}"`);
    const root = path.join(__dirname, "..", "prisma", "migrations");
    for (const dir of readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name))) {
      await sql.query(
        readFileSync(path.join(root, dir.name, "migration.sql"), "utf8")
      );
    }
    state.db = new PrismaClient({
      adapter: new PrismaPg(
        { connectionString: url, options: `-c search_path=${schema}` },
        { schema }
      ),
    });
  }, 60_000);
  afterAll(async () => {
    await state.db?.$disconnect();
    if (sql) {
      await sql.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await sql.end();
    }
  });
  beforeEach(async () => {
    await state.db.operationalEvent.deleteMany();
  });

  it("deletes only events past the retention period, across batches", async () => {
    const event = { source: "SYSTEM" as const, message: "sweep" };
    await state.db.operationalEvent.createMany({
      data: [
        ...Array.from({ length: 7 }, () => ({ ...event, createdAt: daysAgo(31) })),
        { ...event, message: "recent", createdAt: daysAgo(29) },
      ],
    });
    expect(await deleteOldEvents({ days: 30, batchSize: 3, pauseMs: 0 })).toBe(7);
    const left = await state.db.operationalEvent.findMany();
    expect(left.map((row) => row.message)).toEqual(["recent"]);
  });

  it("stops at the batch limit", async () => {
    await state.db.operationalEvent.createMany({
      data: Array.from({ length: 7 }, () => ({
        source: "SYSTEM" as const, message: "sweep", createdAt: daysAgo(31),
      })),
    });
    const run = { days: 30, batchSize: 2, maxBatches: 2, pauseMs: 0 };
    expect(await deleteOldEvents(run)).toBe(4);
    expect(await state.db.operationalEvent.count()).toBe(3);
  });

  it("keeps post history and failed token refreshes at any age", async () => {
    const createdAt = daysAgo(400);
    await state.db.operationalEvent.createMany({
      data: [
        { source: "WORKER", message: "post", payload: { postId: "p1" }, createdAt },
        { source: "TOKEN_REFRESH", level: "ERROR", message: "token", createdAt },
        { source: "WORKER", level: "ERROR", message: "job", payload: { jobId: "1" }, createdAt },
      ],
    });
    expect(await deleteOldEvents({ days: 30, pauseMs: 0 })).toBe(1);
    const left = await state.db.operationalEvent.findMany({ orderBy: { message: "asc" } });
    expect(left.map((row) => row.message)).toEqual(["post", "token"]);
  });

  it("finds the ads of several posts in one query", async () => {
    const comment = (postId: string, id: string) => ({
      object: "instagram",
      payload: { entry: [{ changes: [{ field: "comments", value: { media: { id, original_media_id: postId } } }] }] },
    });
    await state.db.webhookEvent.createMany({
      data: [
        comment("p1", "ad1"), comment("p1", "ad1"), comment("p2", "ad2"), comment("p3", "ad3"),
        { object: "post.published", payload: { id: "x" } },
        { ...comment("p1", "expired"), createdAt: daysAgo(91) },
      ],
    });
    expect(await adMediaFor(["p1", "p2"])).toEqual(
      new Map([["p1", ["ad1"]], ["p2", ["ad2"]]])
    );
  });
});
