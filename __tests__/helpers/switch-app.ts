/**
 * One Instagram account in a real database, with Meta and Zernio in memory and
 * the app's own routes and workers around them. The test file mocks the
 * database client, the session and the queues, and passes their state in `h`.
 */
import { createHmac, randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, vi } from "vitest";
import type { PrismaClient } from "@/app/generated/prisma/client";
import { GET as callback } from "@/app/api/instagram/unified/callback/route";
import { GET as preview, POST as startSwitch } from "@/app/api/instagram/switch/route";
import { POST as metaWebhook } from "@/app/api/webhook/route";
import { encryptToken } from "@/lib/meta/oauth";
import { savePost } from "@/lib/posts/mutate";
import { processPostJob } from "@/lib/posts/worker";
import { createDMWorker } from "@/lib/queue/dm-worker";
import { handleZernioWebhook } from "@/lib/zernio/webhook-handler";
import { ALL_UNIFIED_PERMISSIONS, fakeMeta } from "./fake-meta";
import { fakeRedis } from "./fake-redis";
import { fakeZernioApp } from "./fake-zernio-app";
import { openTestDatabase } from "./test-database";

type Job = { id: string; name: string; data: Record<string, unknown>; attemptsMade: number };
export type SwitchState = {
  db: PrismaClient;
  role: string;
  redis: unknown;
  jobs: Map<string, unknown>;
  handle: unknown;
};
export const BASE = "https://app.example.com";
export const HOUR = 3_600_000;
/** One account, two IDs, as in reality: Meta's professional ID and Zernio's app-scoped one. */
export const META_ID = "17841400000000001";
export const ZERNIO_ID = "28000000000000001";

export function switchApp(h: SwitchState, url: string | undefined) {
  const meta = fakeMeta();
  const zernio = fakeZernioApp();
  let test: Awaited<ReturnType<typeof openTestDatabase>>;

  beforeAll(async () => {
    test = await openTestDatabase(url!, "switch");
    h.db = test.db;
    await h.db.user.create({ data: { id: "owner" } });
    await h.db.workspace.create({ data: { id: "ws", name: "ws", ownerId: "owner" } });
    await h.db.workspaceMember.create({ data: { workspaceId: "ws", userId: "owner", role: "OWNER" } });
    createDMWorker();
  }, 60_000);
  afterAll(() => test?.close());

  beforeEach(async () => {
    vi.useRealTimers();
    for (const [name, value] of Object.entries({
      NEXTAUTH_URL: BASE, NEXTAUTH_SECRET: "state-secret", ENCRYPTION_KEY: "a".repeat(64),
      META_APP_ID: "111", META_LOGIN_CONFIG_ID: "222", FACEBOOK_APP_SECRET: "meta-secret",
      INSTAGRAM_APP_SECRET: "",
    }))
      vi.stubEnv(name, value);
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) =>
      new URL(String(input)).hostname === "zernio.com" ? zernio.fetch(input, init) : meta.fetch(input, init)
    );
    for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
    h.role = "OWNER";
    h.redis = fakeRedis();
    h.jobs.clear();
    meta.state.reset();
    zernio.state.reset();
    await h.db.scheduledPost.deleteMany();
    await h.db.socialAccount.deleteMany();
    await h.db.zernioConnection.deleteMany();
    await h.db.webhookEvent.deleteMany();
    await h.db.operationalEvent.deleteMany();
    await h.db.postbackDelivery.deleteMany();

    zernio.state.accounts = [{ _id: "z1", platform: "instagram", profileId: "profile", platformUserId: ZERNIO_ID, username: "shop", metadata: { instagramScopedId: META_ID } }];
    zernio.state.webhooks = [{ _id: "hook", url: `${BASE}/api/zernio/webhook/ws/zc` }];
    zernio.state.comments.set("post1", []);
    meta.state.accounts.set(META_ID, { id: META_ID, username: "shop" });
    meta.state.media.set("post1", { owner: META_ID, comments: [] });
    meta.state.followers.set("fan", true);
    grant();

    await h.db.zernioConnection.create({
      data: { id: "zc", workspaceId: "ws", apiKey: encryptToken("key"), webhookSecret: encryptToken("zernio-secret"), profileId: "profile", webhookId: "hook" },
    });
    await h.db.socialAccount.create({
      data: {
        id: "acc", workspaceId: "ws", platformUserId: ZERNIO_ID, username: "shop", accessToken: "",
        provider: "ZERNIO", zernioAccountId: "z1", zernioConnectionId: "zc", webhookSubscribed: true,
      },
    });
    await h.db.automation.create({
      data: {
        id: "auto", workspaceId: "ws", socialAccountId: "acc", name: "Guide", postId: "post1", isActive: true,
        keywords: ["guide"], dmMessage: "Here is the guide", dmTriggerEnabled: true,
        createdAt: new Date(Date.now() - 24 * HOUR),
      },
    });
  });

  function grant(token: Partial<Parameters<typeof meta.state.tokens.set>[1]> = {}) {
    meta.state.codes.set("code", "business-token");
    meta.state.tokens.set("business-token", {
      businessId: "biz", permissions: ALL_UNIFIED_PERMISSIONS, accounts: [META_ID], ...token,
    });
  }
  const post = (body: unknown) =>
    startSwitch(new Request(`${BASE}/api/instagram/switch`, {
      method: "POST", headers: { "content-type": "application/json", origin: BASE }, body: JSON.stringify(body),
    }));
  async function look(to = "META") {
    const response = await preview(new Request(`${BASE}/api/instagram/switch?socialAccountId=acc&to=${to}`));
    return (await response.json()).data;
  }
  async function toMeta(movePosts = false, params: Record<string, string> = { code: "code" }) {
    const { data } = await (await post({ socialAccountId: "acc", to: "META", movePosts })).json();
    const query = new URLSearchParams({ state: new URL(data.authUrl).searchParams.get("state")!, ...params });
    const response = await callback(new NextRequest(`${BASE}/api/instagram/unified/callback?${query}`));
    const to = new URL(response.headers.get("location")!).searchParams;
    return to.get("instagram") === "switched" ? "switched" : to.get("reason");
  }
  async function toZernio() {
    const payload = await (await post({ socialAccountId: "acc", to: "ZERNIO" })).json();
    return payload.success ? "switched" : payload.reason;
  }
  const account = () => h.db.socialAccount.findUniqueOrThrow({ where: { id: "acc" } });
  /** Everything a failed switch must leave alone. */
  const everything = async () => ({
    account: { ...(await account()), updatedAt: null },
    targets: await h.db.scheduledPostTarget.findMany({ orderBy: { id: "asc" } }),
    snapshots: await h.db.providerSnapshot.count(),
  });

  async function schedule(caption = "Later", at = new Date(Date.now() + 2 * HOUR), mimeType = "image/jpeg") {
    const { id } = await savePost({ workspaceId: "ws", userId: "owner" }, {
      idempotencyKey: randomUUID(), intent: "schedule", caption, timezone: "UTC", scheduledAt: at.toISOString(),
      media: [{ url: "https://cdn.example.com/a", mimeType }], targets: [{ socialAccountId: "acc" }],
    });
    return id;
  }
  async function runPostWorker() {
    for (const target of await h.db.scheduledPostTarget.findMany({ include: { post: true } }))
      await processPostJob("publish", { targetId: target.id, postId: target.postId, revision: target.post.revision });
  }
  const targetOf = (postId: string) => h.db.scheduledPostTarget.findFirstOrThrow({ where: { postId } });

  async function runJobs() {
    const handle = h.handle as (job: Job) => Promise<void>;
    const jobs = [...h.jobs.values()] as Job[];
    h.jobs.clear();
    for (const job of jobs) await handle(job);
  }
  function zernioEvent(event: Record<string, unknown>) {
    const body = JSON.stringify({ id: randomUUID(), account: { id: "z1", platform: "instagram" }, ...event });
    return handleZernioWebhook(new Request(`${BASE}/api/zernio/webhook/ws/zc`, {
      method: "POST", body,
      headers: { "x-zernio-signature": createHmac("sha256", "zernio-secret").update(body).digest("hex") },
    }), "ws", "zc");
  }
  function metaEvent(entry: Record<string, unknown>) {
    const body = JSON.stringify({ object: "instagram", entry: [{ id: META_ID, time: 1, ...entry }] });
    return metaWebhook(new NextRequest(`${BASE}/api/webhook`, {
      method: "POST", body,
      headers: { "x-hub-signature-256": `sha256=${createHmac("sha256", "meta-secret").update(body).digest("hex")}` },
    }));
  }
  const viaZernio = {
    comment: (id: string) => zernioEvent({ event: "comment.received", comment: { id, platformPostId: "post1", text: "guide", author: { id: "fan", username: "fan" } } }),
    message: (mid: string, sentAt: Date, extra = {}) => zernioEvent({ event: "message.received", conversation: { id: "zconv", participantId: "fan" },
      message: { platformMessageId: mid, direction: "incoming", text: "guide", sentAt: sentAt.toISOString(), sender: { id: "fan" } }, ...extra }),
    tap: (mid: string, sentAt: Date) => viaZernio.message(mid, sentAt, { metadata: { postbackPayload: "reveal:auto:open" } }),
  };
  const viaMeta = {
    comment: (id: string) => metaEvent({ changes: [{ field: "comments", value: { comment_id: id, text: "guide", from: { id: "fan", username: "fan" }, media: { id: "post1" } } }] }),
    message: (mid: string, at: Date) => metaEvent({ messaging: [{ timestamp: at.getTime(), sender: { id: "fan" }, message: { mid, text: "guide" } }] }),
    tap: (mid: string, at: Date) => metaEvent({ messaging: [{ timestamp: at.getTime(), sender: { id: "fan" }, postback: { mid, payload: "reveal:auto:open" } }] }),
  };
  const metaComment = (id: string, text = "guide") => ({ id, text, timestamp: new Date().toISOString(), from: { id: "fan", username: "fan" } });
  const zernioComment = (id: string) => ({ id, message: "guide", createdTime: new Date().toISOString(), from: { id: "fan", username: "fan" } });

  return {
    meta, zernio, grant, post, look, toMeta, toZernio, account, everything, schedule, runPostWorker,
    targetOf, runJobs, zernioEvent, metaEvent, viaZernio, viaMeta, metaComment, zernioComment,
  };
}
