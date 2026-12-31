import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/app/generated/prisma/client";
import { switchApp } from "./helpers/switch-app";

const h = vi.hoisted(() => ({
  db: undefined as unknown as PrismaClient,
  role: "OWNER",
  redis: undefined as unknown,
  jobs: new Map<string, unknown>(),
  handle: undefined as unknown,
}));
vi.mock("@/lib/db/client", () => ({
  get prisma() {
    return h.db;
  },
}));
vi.mock("@/lib/auth", () => ({ auth: async () => ({ user: { id: "owner" } }) }));
vi.mock("@/lib/workspace-access", () => ({
  canManageWorkspace: (role: string) => role !== "MEMBER",
  getCurrentWorkspaceContext: async () => ({ workspaceId: "ws", userId: "owner", role: h.role }),
}));
vi.mock("@/lib/ops/worker-health", () => ({ recordWorkerAlert: vi.fn() }));
vi.mock("@/lib/utils/rate-limiter", () => ({
  reserveDMSlot: async () => ({ allowed: true }),
  releaseDMSlot: vi.fn(),
}));
vi.mock("@/lib/queue/client", async (original) => ({
  ...(await original<typeof import("@/lib/queue/client")>()),
  getRedisConnection: () => h.redis,
  getDMQueue: () => ({
    add: async (name: string, data: Record<string, unknown>, options?: { jobId?: string }) => {
      const id = options?.jobId ?? `job${h.jobs.size}`;
      if (!h.jobs.has(id)) h.jobs.set(id, { id, name, data, attemptsMade: 0 });
    },
  }),
}));
vi.mock("bullmq", async (original) => ({
  ...(await original<typeof import("bullmq")>()),
  Worker: class {
    constructor(_name: string, handle: unknown) {
      h.handle = handle;
    }
    on() {}
  },
}));

const url = process.env.TEST_DATABASE_URL;
const MINUTE = 60_000;
const ctx = { workspaceId: "ws", userId: "owner" };
/** More runs: SEEDS=200 SEED_FROM=1000 npx vitest run __tests__/switch-random.db.test.ts */
const from = Number(process.env.SEED_FROM ?? 1);
const runs = Number(process.env.SEEDS ?? 40);

/**
 * Random switches in both directions, mixed with process stops, outages, lost
 * answers, requests that Zernio carries out minutes later, edits, cancels and two workers on one post. Every post has to go
 * out once, or be held back for the owner because it got too late.
 */
describe.skipIf(!url)("random switches with scheduled posts", () => {
  const { meta, zernio, toMeta, toZernio, account, schedule, runPostWorker } = switchApp(h, url);
  const inMinutes = (n: number) => new Date(Date.now() + n * MINUTE);

  function numbers(seed: number) {
    return () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  }
  /** The stopped process loses its database connections, also ones it was still opening. */
  async function cutDatabase() {
    await new Promise((resolve) => setTimeout(resolve, 30));
    for (let i = 0; i < 6; i++) {
      await h.db.$queryRaw`
        SELECT DISTINCT a.pid, pg_terminate_backend(a.pid)
        FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid
        WHERE a.state = 'idle in transaction' AND a.pid <> pg_backend_pid()
          AND a.datname = current_database()
          AND l.relation IN ('"SocialAccount"'::regclass, '"ScheduledPostTarget"'::regclass)`;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  it.each(Array.from({ length: runs }, (_, i) => from + i))("seed %i", async (seed) => {
    const random = numbers(seed * 7919);
    const pick = <T>(items: T[]) => items[Math.floor(random() * items.length)];
    const { savePost, actOnPost } = await import("@/lib/posts/mutate");
    const { processPostJob } = await import("@/lib/posts/worker");
    const log: string[] = [];
    const live = new Set<string>();
    let texts = 0;
    let faults = 0;
    const revisionOf = async (id: string) =>
      (await h.db.scheduledPost.findUniqueOrThrow({ where: { id } })).revision;
    const add = async () => {
      live.add(await schedule(`P${texts++}`, inMinutes(15 + Math.floor(random() * 60))));
    };
    /** Faults only while a post is marked: ordinary publishing has its own rules. */
    const work = async (chance: number) => {
      const open = await h.db.scheduledPostTarget.findMany({
        where: { status: { notIn: ["PUBLISHED", "CANCELLED", "FAILED"] } },
        include: { post: true },
      });
      for (const target of open) {
        faults = target.switchStartedAt ? chance : 0;
        const run = () =>
          processPostJob("publish", {
            targetId: target.id, postId: target.postId, revision: target.post.revision,
          }).catch(() => {});
        await Promise.all([run(), random() < 0.3 ? run() : null]);
      }
      faults = 0;
    };
    const switchNow = async (chance: number) => {
      const on = (await account()).provider;
      meta.state.codes.set("code", "business-token");
      if (random() < 0.4) {
        const at = Math.floor(random() * 5);
        let n = 0;
        zernio.state.stop = (c) =>
          c.path.startsWith("/posts") && n++ === at ? pick(["before", "after"] as const) : undefined;
      }
      faults = chance;
      let done = false;
      const stopped = async () => {
        while (!zernio.state.stopped && !done) await new Promise((resolve) => setTimeout(resolve, 5));
        if (done) return "";
        await cutDatabase();
        return "stopped";
      };
      const result = await Promise.race([
        (on === "ZERNIO" ? toMeta(true) : toZernio()).finally(() => (done = true)),
        stopped(),
      ]);
      done = true;
      faults = 0;
      zernio.state.stop = () => undefined;
      zernio.state.stopped = false;
      log.push(`${on}->${result}`);
    };
    const edit = async () => {
      const id = pick([...live]);
      await savePost(ctx, {
        idempotencyKey: crypto.randomUUID(), revision: await revisionOf(id), intent: "schedule",
        caption: `P${texts++}`, timezone: "UTC", scheduledAt: inMinutes(20 + Math.floor(random() * 40)).toISOString(),
        media: [{ url: "https://cdn.example.com/a", mimeType: "image/jpeg" }],
        targets: [{ socialAccountId: "acc" }],
      }, id);
      log.push("edit");
    };
    const cancel = async () => {
      const id = pick([...live]);
      await actOnPost(ctx, id, { action: "cancel", revision: await revisionOf(id) });
      live.delete(id);
      log.push("cancel");
    };

    zernio.state.fail = (c) =>
      random() < faults && !c.path.startsWith("/accounts") ? pick([429, 500, 503]) : undefined;
    zernio.state.lose = () => random() < faults;
    zernio.state.delay = (c) =>
      c.method === "PUT" && random() < faults ? Math.ceil(random() * 5) * MINUTE : 0;
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    await add();
    await add();
    await runPostWorker();
    for (let step = 0; step < 9; step++) {
      const outage = random() < 0.1;
      const chance = outage ? 1 : random() < 0.6 ? 0.35 : 0;
      const what = random();
      try {
        if (what < 0.5) await switchNow(chance);
        else if (what < 0.65) await add();
        else if (what < 0.8) await edit();
        else if (what < 0.87 && live.size > 1) await cancel();
      } catch (error) {
        log.push(`(${(error as Error).message.slice(0, 40)})`);
      }
      const minutes = Math.floor(random() * (outage ? 90 : 9));
      for (let i = 0; i < minutes; i++) {
        vi.setSystemTime(Date.now() + MINUTE);
        zernio.state.publishDue(Date.now());
        await work(chance);
      }
    }
    for (let i = 0; i < 75; i++) {
      vi.setSystemTime(Date.now() + 2 * MINUTE);
      zernio.state.publishDue(Date.now());
      await work(0);
    }

    const targets = await h.db.scheduledPostTarget.findMany({ include: { post: true } });
    const out = [
      ...[...zernio.state.posts.values()].filter((p) => p.status === "published").map((p) => p.content),
      ...meta.state.published.map((p) => String(meta.state.containers.get(p.containerId)!.params.caption)),
    ];
    const wrong: string[] = [];
    for (const target of targets) {
      const text = target.post.caption;
      const times = out.filter((c) => c === text).length;
      const held = target.lastErrorCode === "HELD_UP";
      const expected = live.has(target.postId) && !held ? 1 : 0;
      if (times !== expected) wrong.push(`${text}: out ${times} times instead of ${expected}`);
      if (expected && target.status !== "PUBLISHED") wrong.push(`${text}: ${target.status} ${target.lastError}`);
      if (held) log.push(`held:${text}`);
      if (target.switchStartedAt) wrong.push(`${text}: still marked`);
    }
    for (const text of out)
      if (!targets.some((t) => t.post.caption === text)) wrong.push(`${text}: out although it was edited`);
    expect(wrong, log.join(" ")).toEqual([]);
    if (process.env.SEEDS) console.info(`seed ${seed}:`, log.join(" "));
  }, 30_000);
});
