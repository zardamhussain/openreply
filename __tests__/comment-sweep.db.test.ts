/** The sweep, the webhook and the real job handler, counting what is sent. */
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@/app/generated/prisma/client";
import { fakeRedis } from "./helpers/fake-redis";
import { fakeZernio } from "./helpers/fake-zernio";

type Job = { id: string; name: string; data: Record<string, unknown>; attemptsMade: number };
const state = vi.hoisted(() => ({
  db: undefined as unknown as PrismaClient,
  jobs: [] as unknown[],
  redis: undefined as unknown,
  handle: undefined as unknown,
}));
vi.mock("@/lib/db/client", () => ({
  get prisma() {
    return state.db;
  },
}));
vi.mock("@/lib/meta/oauth", () => ({ decryptToken: (value: string) => value }));
vi.mock("@/lib/ops/worker-health", () => ({ recordWorkerAlert: vi.fn() }));
vi.mock("@/lib/utils/rate-limiter", () => ({
  reserveDMSlot: async () => ({ allowed: true }),
  releaseDMSlot: vi.fn(),
}));
vi.mock("@/lib/queue/client", async (original) => ({
  ...(await original<typeof import("@/lib/queue/client")>()),
  getRedisConnection: () => state.redis,
  getDMQueue: () => ({
    add: async (name: string, data: Record<string, unknown>) => {
      state.jobs.push({ id: `job${state.jobs.length}`, name, data, attemptsMade: 0 });
    },
  }),
}));
vi.mock("bullmq", async (original) => ({
  ...(await original<typeof import("bullmq")>()),
  Worker: class {
    constructor(_name: string, handle: unknown) {
      state.handle = handle;
    }
    on() {}
  },
}));
import { reconcileComments } from "@/lib/polling/comment-reconciler";
import { processInstagramWebhook } from "@/lib/queue/process-webhook";
import { createDMWorker } from "@/lib/queue/dm-worker";

const url = process.env.TEST_DATABASE_URL;
const schema = "sweep_test_" + randomUUID().replaceAll("-", "");
const zernio = fakeZernio();
let sql: Client;

describe.skipIf(!url)("replies to one comment", () => {
  beforeAll(async () => {
    sql = new Client({ connectionString: url });
    await sql.connect();
    await sql.query(`CREATE SCHEMA "${schema}"`);
    await sql.query(`SET search_path TO "${schema}"`);
    const root = path.join(__dirname, "..", "prisma", "migrations");
    for (const dir of readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name)))
      await sql.query(readFileSync(path.join(root, dir.name, "migration.sql"), "utf8"));
    state.db = new PrismaClient({
      adapter: new PrismaPg(
        { connectionString: url, options: `-c search_path=${schema}` },
        { schema }
      ),
    });
    await state.db.user.create({ data: { id: "u" } });
    await state.db.workspace.create({ data: { id: "w", name: "W", ownerId: "u" } });
    await state.db.zernioConnection.create({
      data: { id: "z", workspaceId: "w", apiKey: "key", webhookSecret: "s" },
    });
    await state.db.socialAccount.create({
      data: {
        id: "a", workspaceId: "w", platformUserId: "ig", username: "owner", accessToken: "",
        provider: "ZERNIO", zernioAccountId: "za", zernioConnectionId: "z",
      },
    });
    const shared = {
      workspaceId: "w", socialAccountId: "a", postId: "post", dmMessage: "Here you go",
      createdAt: new Date(Date.now() - 86_400_000),
    };
    await state.db.automation.createMany({
      data: [
        { ...shared, id: "guide", name: "Guide", keywords: ["GUIDE"], publicReplyEnabled: true, publicReplyMessage: "Sent!" },
        { ...shared, id: "price", name: "Price", keywords: ["PRICE"] },
      ],
    });
    vi.stubGlobal("fetch", zernio.fetchMock);
    vi.spyOn(console, "log").mockImplementation(() => {});
    state.redis = fakeRedis();
    createDMWorker();
  }, 60_000);
  afterAll(async () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await state.db?.$disconnect();
    if (sql) {
      await sql.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await sql.end();
    }
  });

  it("sends one public reply and one DM when sweeps and a late webhook all find it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    zernio.state.comments.set("post", [
      { id: "c1", message: "GUIDE please", createdTime: new Date(Date.now() - 60_000).toISOString(), from: { id: "fan", username: "fan" } },
    ]);
    // Like BullMQ: jobs side by side, and a failed one again, 3 times at most.
    async function run() {
      const handle = state.handle as (job: Job) => Promise<void>;
      let jobs = state.jobs.splice(0) as Job[];
      for (let attempt = 0; attempt < 3 && jobs.length > 0; attempt++) {
        const results = await Promise.allSettled(jobs.map((job) => handle(job)));
        jobs = jobs.filter((_, i) => results[i].status === "rejected");
      }
      expect(jobs).toHaveLength(0);
    }

    await reconcileComments();
    vi.advanceTimersByTime(11 * 60_000);
    await reconcileComments(); // the first job is still waiting
    await processInstagramWebhook({
      provider: "ZERNIO",
      workspaceId: "w",
      payload: {
        object: "instagram",
        entry: [{ id: "ig", time: 1, changes: [{ field: "comments", value: { id: "c1", text: "GUIDE please", from: { id: "fan", username: "fan" }, media: { id: "post" } } }] }],
      } as Parameters<typeof processInstagramWebhook>[0]["payload"],
    });
    expect(state.jobs).toHaveLength(3);
    await run();

    vi.advanceTimersByTime(11 * 60_000);
    await reconcileComments();
    expect(state.jobs).toHaveLength(0);

    expect(zernio.state.sends.sort()).toEqual([
      "/inbox/comments/post",
      "/inbox/comments/post/c1/private-reply",
    ]);
  });
});
