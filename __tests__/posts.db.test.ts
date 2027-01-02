import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/app/generated/prisma/client";
import { beforeAll, afterAll, describe, it, expect, vi } from "vitest";
import type { WorkspaceContext } from "@/lib/workspace-access";

vi.mock("@/lib/posts/jobs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/posts/jobs")>();
  const { Queue } = await import("bullmq");
  const { getRedisConnection } = await import("@/lib/queue/client");
  const name = "scheduler-test-" + (await import("node:crypto")).randomUUID();
  let queue: ReturnType<typeof actual.getPostQueue> | undefined;
  return {
    ...actual,
    POST_QUEUE: name,
    SCHEDULER_HEARTBEAT: name + "-heartbeat",
    getPostQueue: () =>
      (queue ??= new Queue(name, {
        connection: getRedisConnection(),
        defaultJobOptions: { removeOnComplete: true, removeOnFail: true },
      })),
  };
});
const state = vi.hoisted(() => ({ db: undefined as unknown as PrismaClient }));
vi.mock("@/lib/db/client", () => ({
  get prisma() {
    return state.db;
  },
}));
vi.mock("@/lib/polling/comment-reconciler", () => ({
  reconcileComments: vi.fn(),
}));
vi.mock("@/lib/workspace-access", () => ({
  canManageWorkspace: () => true,
  getCurrentWorkspaceContext: vi.fn(),
}));
vi.mock("@/lib/scheduler/provider", () => ({
  preparePublication: vi.fn(async () => "container"),
  checkPreparation: vi.fn(async () => true),
  publishPrepared: vi.fn(async () => ({ remotePostId: "published" })),
  verifyPublication: vi.fn(async () => ({
    nativePostId: "native",
    permalink: "https://www.threads.net/@sample/post/test",
  })),
  resolveUnknownPublication: vi.fn(async () => null),
  cancelRemotePublication: vi.fn(),
  PublicationCancelledError: class extends Error {},
  PublicationRejectedError: class extends Error {},
  PublicationFailedError: class extends Error {},
  PublicationTransientError: class extends Error {},
  PublicationRateLimitError: class extends Error {},
  PublicationDuplicateError: class extends Error {},
  RemoteUnreachableError: class extends Error {},
}));
import { savePost, actOnPost } from "@/lib/posts/mutate";
import { getPostQueue } from "@/lib/posts/jobs";
import { getRedisConnection } from "@/lib/queue/client";
import {
  processPostJob,
  reconcilePostJobs,
  startPostWorker,
} from "@/lib/posts/worker";
import { getPost } from "@/lib/posts/query";
import {
  publishPrepared,
  preparePublication,
  cancelRemotePublication,
  verifyPublication,
  PublicationRejectedError,
} from "@/lib/scheduler/provider";

const url = process.env.TEST_DATABASE_URL,
  schema = "post_test_" + randomUUID().replaceAll("-", "");
let sql: Client, context: WorkspaceContext;
const config = {
  version: 1,
  name: "Guide replies",
  keywords: ["guide"],
  dmMessage: "Here is the guide.",
};
function payload() {
  return {
    idempotencyKey: randomUUID(),
    intent: "publish",
    timezone: "UTC",
    caption: "Guide",
    media: [],
    targets: [{ socialAccountId: "threads", campaignConfig: config }],
  };
}
it("rejects a new video without a public thumbnail before opening a database transaction", async () => {
  const video = { url: "https://cdn.example.com/clip.mp4" };
  for (const thumbnailUrl of [undefined, "http://localhost/cover.jpg"]) {
    await expect(savePost({} as WorkspaceContext, {
      ...payload(), media: [{ ...video, thumbnailUrl }],
    })).rejects.toThrow("public HTTPS thumbnail");
  }
});
describe.skipIf(!url)("scheduled posts database lifecycle", () => {
  beforeAll(async () => {
    sql = new Client({ connectionString: url });
    await sql.connect();
    // now() is written to columns without a time zone, which Prisma reads as UTC.
    await sql.query("SET TIME ZONE 'UTC'");
    await sql.query('CREATE SCHEMA "' + schema + '"');
    await sql.query('SET search_path TO "' + schema + '"');
    const root = path.join(__dirname, "..", "prisma", "migrations");
    for (const dir of readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name))) {
      await sql.query(
        readFileSync(path.join(root, dir.name, "migration.sql"), "utf8"),
      );
    }
    state.db = new PrismaClient({
      adapter: new PrismaPg(
        { connectionString: url, options: "-c search_path=" + schema },
        { schema },
      ),
    });
    await state.db.user.create({ data: { id: "owner" } });
    const workspace = await state.db.workspace.create({
      data: { id: "ws", name: "Workspace", ownerId: "owner" },
    });
    context = { userId: "owner", workspaceId: "ws", role: "OWNER", workspace };
    await state.db.socialAccount.create({
      data: {
        id: "threads",
        workspaceId: "ws",
        platform: "THREADS",
        username: "sample",
        platformUserId: "123",
        accessToken: "mock",
      },
    });
  }, 60000);
  afterAll(async () => {
    await state.db?.$disconnect();
    if (sql) {
      await sql.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
      await sql.end();
    }
  });
  it("stores direct media URLs and duplicates them in carousel order", async () => {
    const media=[
      {url:"https://cdn.example.com/clip?version=2",mimeType:"video/mp4",thumbnailUrl:"https://cdn.example.com/poster.jpg"},
      {url:"https://cdn.example.com/cover.jpg",mimeType:"image/jpeg"},
    ];
    const post=await savePost(context,{...payload(),intent:"draft",media});
    const copy=await actOnPost(context,post.id,{revision:post.revision,action:"duplicate",idempotencyKey:randomUUID()});
    for (const id of [post.id,copy.id]) expect((await getPost("ws",id)).media).toMatchObject(media.map((m,position)=>({...m,position,sizeBytes:null})));
  });
  it("publishes and activates exactly once across repeated submissions and job deliveries", async () => {
    const input = payload();
    const post = await savePost(context, input);
    expect(await savePost(context, input)).toEqual(post);
    await expect(
      savePost(context, { ...input, caption: "different" }),
    ).rejects.toMatchObject({ status: 409 });
    const target = (await getPost("ws", post.id)).targets[0];
    const job = {
      targetId: target.id,
      postId: post.id,
      revision: post.revision,
    };
    await Promise.all([
      processPostJob("publish", job),
      processPostJob("publish", job),
    ]);
    await Promise.all([
      processPostJob("activate", job),
      processPostJob("activate", job),
    ]);
    expect(publishPrepared).toHaveBeenCalledTimes(1);
    expect(
      await state.db.automation.findMany({ where: { workspaceId: "ws" } }),
    ).toMatchObject([
      { postId: "native", isActive: true, socialAccountId: "threads" },
    ]);
    expect((await getPost("ws", post.id)).targets[0]).toMatchObject({
      campaignStatus: "ACTIVE",
      status: "PUBLISHED",
    });
    await expect(getPost("other", post.id)).rejects.toMatchObject({
      status: 404,
    });
    const copy = await actOnPost(context, post.id, {
      action: "duplicate",
      revision: 1,
      idempotencyKey: randomUUID(),
    });
    expect((await getPost("ws", copy.id)).targets[0]).toMatchObject({
      nativePostId: null,
      campaignId: null,
      status: "DRAFT",
      campaignStatus: "PENDING",
    });
  });
  it("rejects foreign accounts and stale revisions and prevents a cancelled job from publishing", async () => {
    const input = {
      ...payload(),
      intent: "schedule",
      scheduledAt: new Date(Date.now() + 3600000).toISOString(),
    };
    await expect(
      savePost({ ...context, workspaceId: "other" }, input),
    ).rejects.toMatchObject({ status: 400 });
    const post = await savePost(context, input);
    const target = (await getPost("ws", post.id)).targets[0];
    const next = await savePost(context, { ...input, revision: 1 }, post.id);
    await expect(
      actOnPost(context, post.id, { action: "cancel", revision: 1 }),
    ).rejects.toMatchObject({ status: 409 });
    await actOnPost(context, post.id, {
      action: "cancel",
      revision: next.revision,
    });
    const before = vi.mocked(publishPrepared).mock.calls.length;
    await processPostJob("publish", {
      targetId: target.id,
      postId: post.id,
      revision: 1,
    });
    expect(vi.mocked(publishPrepared).mock.calls.length).toBe(before);
    expect((await getPost("ws", post.id)).targets[0].status).toBe("CANCELLED");
  });
  it("publishes two destinations independently and binds both campaigns to their own native post", async () => {
    const account = await state.db.socialAccount.create({
      data: {
        workspaceId: "ws",
        platform: "INSTAGRAM",
        username: "sample-ig",
        platformUserId: "123",
        accessToken: "mock",
      },
    });
    const post = await state.db.scheduledPost.create({
      data: {
        workspaceId: "ws",
        createdById: "owner",
        caption: "Guide",
        scheduledAt: new Date(),
        targets: {
          create: [
            {
              socialAccountId: account.id,
              platform: "INSTAGRAM",
              provider: "META",
              status: "SCHEDULED",
              campaignConfig: config,
              campaignStatus: "PENDING",
            },
            {
              socialAccountId: "threads",
              platform: "THREADS",
              provider: "META",
              status: "SCHEDULED",
              campaignConfig: config,
              campaignStatus: "PENDING",
            },
          ],
        },
        media: {
          create: [
            {
              url: "https://cdn.example.com/first.jpg",
              mimeType: "image/jpeg",
              sizeBytes: 1024,
              position: 0,
            },
            {
              url: "https://cdn.example.com/second.jpg",
              mimeType: "image/jpeg",
              sizeBytes: 1024,
              position: 1,
            },
          ],
        },
      },
      include: { targets: true },
    });
    vi.mocked(verifyPublication).mockImplementation(async (input) => ({
      nativePostId: input.platform + "-parent",
      permalink:
        input.platform === "THREADS"
          ? "https://www.threads.net/@sample/post/abc"
          : "https://www.instagram.com/p/abc/",
    }));
    const jobs = post.targets.map((target) => ({
      postId: post.id,
      targetId: target.id,
      revision: post.revision,
    }));
    await Promise.all(jobs.map((job) => processPostJob("publish", job)));
    await Promise.all(jobs.map((job) => processPostJob("activate", job)));
    const published = await state.db.scheduledPostTarget.findMany({
      where: { postId: post.id },
      include: { campaign: true },
    });
    for (const target of published) {
      expect(target).toMatchObject({
        status: "PUBLISHED",
        campaignStatus: "ACTIVE",
        campaign: {
          postId: target.platform + "-parent",
          isActive: true,
          socialAccountId: target.socialAccountId,
        },
      });
    }
    const partial = await state.db.scheduledPost.create({
      data: {
        workspaceId: "ws",
        createdById: "owner",
        scheduledAt: new Date(),
        targets: {
          create: post.targets.map((t) => ({
            socialAccountId: t.socialAccountId,
            platform: t.platform,
            provider: t.provider,
            status: "SCHEDULED",
            campaignStatus: "PENDING",
            campaignConfig: config,
          })),
        },
      },
      include: { targets: true },
    });
    vi.mocked(preparePublication).mockImplementation(async (input) => {
      if (input.platform === "THREADS")
        throw new PublicationRejectedError("Reconnect this account");
      return "instagram-container";
    });
    for (const target of partial.targets) {
      const job = {
        targetId: target.id,
        postId: partial.id,
        revision: partial.revision,
      };
      await processPostJob("publish", job);
      await processPostJob("activate", job);
    }
    const targets = await state.db.scheduledPostTarget.findMany({
      where: { postId: partial.id },
    });
    expect(targets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          platform: "INSTAGRAM",
          status: "PUBLISHED",
          campaignStatus: "ACTIVE",
        }),
        expect.objectContaining({
          platform: "THREADS",
          status: "FAILED",
          campaignId: null,
        }),
      ]),
    );
    vi.mocked(preparePublication).mockResolvedValue("container");
  });
  it("saves, edits, duplicates and publishes the AI-generated choice", async () => {
    const draft = { ...payload(), intent: "draft" };
    const saved = async (id: string) => (await getPost("ws", id)).aiGenerated;
    const plain = await savePost(context, draft);
    expect(await saved(plain.id)).toBe(false);

    const post = await savePost(context, {
      ...draft,
      idempotencyKey: randomUUID(),
      aiGenerated: true,
    });
    expect(await saved(post.id)).toBe(true);
    const copy = await actOnPost(context, post.id, {
      action: "duplicate",
      revision: 1,
      idempotencyKey: randomUUID(),
    });
    expect(await saved(copy.id)).toBe(true);

    // A caller that does not know the field must not remove the disclosure.
    await savePost(context, { ...draft, caption: "Edited", revision: 1 }, post.id);
    expect(await saved(post.id)).toBe(true);
    await savePost(context, { ...draft, revision: 2, aiGenerated: false }, post.id);
    expect(await saved(post.id)).toBe(false);
    await savePost(
      context,
      { ...draft, intent: "publish", revision: 3, aiGenerated: true },
      post.id,
    );

    const target = (await getPost("ws", post.id)).targets[0];
    const job = { targetId: target.id, postId: post.id, revision: 4 };
    vi.mocked(preparePublication).mockClear();
    vi.mocked(publishPrepared).mockClear();
    vi.mocked(preparePublication).mockRejectedValueOnce(
      new PublicationRejectedError("Media refused"),
    );
    await processPostJob("publish", job);
    expect((await getPost("ws", post.id)).targets[0].status).toBe("FAILED");
    await actOnPost(context, post.id, {
      action: "retry-publication",
      revision: 4,
      targetId: target.id,
    });
    await processPostJob("publish", job);
    expect((await getPost("ws", post.id)).targets[0].status).toBe("PUBLISHED");
    expect(
      vi.mocked(preparePublication).mock.calls.map(([input]) => input.aiGenerated),
    ).toEqual([true, true]);
    expect(vi.mocked(publishPrepared).mock.calls[0][0].aiGenerated).toBe(true);
  });
  it("accepts posts written by the previous version, which does not know the AI column", async () => {
    // Exactly the insert older code sends after the migration, and after a rollback.
    await sql.query(
      `INSERT INTO "ScheduledPost" (id, "workspaceId", caption, timezone, "scheduledAt", "updatedAt") VALUES ('old-post', 'ws', 'Old', 'UTC', now(), now())`,
    );
    await sql.query(
      `INSERT INTO "ScheduledPostTarget" (id, "postId", "socialAccountId", platform, provider, status) VALUES ('old-target', 'old-post', 'threads', 'THREADS', 'META', 'SCHEDULED')`,
    );
    vi.mocked(preparePublication).mockClear();
    await processPostJob("publish", { targetId: "old-target", postId: "old-post", revision: 1 });
    expect(vi.mocked(preparePublication).mock.calls[0][0].aiGenerated).toBe(false);
    expect((await getPost("ws", "old-post")).targets[0].status).toBe("PUBLISHED");
  });
  it("retains each confirmed withdrawal when another remote schedule cannot be cancelled", async () => {
    const remoteAccounts = ["remote-one", "remote-two"];
    for (const id of remoteAccounts)
      await state.db.socialAccount.create({
        data: {
          id,
          workspaceId: "ws",
          platform: "THREADS",
          provider: "ZERNIO",
          username: id,
          platformUserId: id,
          accessToken: "fixture",
        },
      });
    const scheduledAt = new Date(Date.now() + 86400000);
    const input = {
      ...payload(),
      intent: "schedule",
      scheduledAt: scheduledAt.toISOString(),
      targets: remoteAccounts.map((socialAccountId) => ({ socialAccountId })),
    };
    const saved = await savePost(context, input);
    const { targets } = await getPost("ws", saved.id);
    for (const t of targets)
      await state.db.scheduledPostTarget.update({
        where: { id: t.id },
        data: { providerPostId: t.id, status: "PUBLISHING" },
      });
    vi.mocked(cancelRemotePublication)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("network unavailable"));
    await expect(
      actOnPost(context, saved.id, { action: "cancel", revision: 1 }),
    ).rejects.toMatchObject({ status: 409 });
    const partial = await getPost("ws", saved.id);
    expect(partial.cancelledAt).toBeNull();
    expect(partial.targets.map((t) => t.status)).toEqual([
      "CANCELLED",
      "PUBLISHING",
    ]);
    await actOnPost(context, saved.id, { action: "cancel", revision: 1 });
    expect(
      vi.mocked(cancelRemotePublication).mock.calls.map((c) => c[1]),
    ).toEqual([targets[0].id, targets[1].id, targets[1].id]);
    expect((await getPost("ws", saved.id)).cancelledAt).toBeInstanceOf(Date);
  });
  it.skipIf(!process.env.TEST_REDIS_URL)(
    "recreates a lost delayed BullMQ job and publishes after a worker restart",
    async () => {
      vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
      const post = await savePost(context, {
        ...payload(),
        intent: "schedule",
        scheduledAt: new Date(Date.now() + 1500).toISOString(),
        targets: [{ socialAccountId: "threads" }],
      });
      const target = (await getPost("ws", post.id)).targets[0];
      const queue = getPostQueue();
      let worker: ReturnType<typeof startPostWorker> | undefined;
      try {
        await reconcilePostJobs();
        const scheduled = (await queue.getDelayed()).find(
          (job) => job.data.targetId === target.id,
        );
        expect(scheduled).toBeDefined();
        await scheduled!.remove();
        expect(await queue.getJob(scheduled!.id!)).toBeUndefined();
        const before = vi.mocked(publishPrepared).mock.calls.length;
        worker = startPostWorker();
        await vi.waitFor(
          async () => {
            expect((await getPost("ws", post.id)).targets[0].status).toBe(
              "PUBLISHED",
            );
          },
          { interval: 100, timeout: 10000 },
        );
        expect(vi.mocked(publishPrepared).mock.calls.length).toBe(before + 1);
      } finally {
        await worker?.close();
        await queue.obliterate();
        await queue.close();
        await getRedisConnection().quit();
        vi.unstubAllEnvs();
      }
    },
    15000,
  );
});
