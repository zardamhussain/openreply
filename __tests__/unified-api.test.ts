import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/db/client", () => ({ prisma: {} }));
import type { ProviderAccount } from "@/lib/instagram/context";
import {
  createInstagramContext,
  getConversations,
  getMediaInsights,
  getRecentMediaComments,
  getUserFollowStatus,
  getUserInfo,
  getUserMedia,
  sendCommentReply,
  sendDirectMessageWithButton,
  sendPrivateReply,
  sendPrivateReplyWithButton,
} from "@/lib/instagram/provider";
import { RateLimitError, TokenExpiredError } from "@/lib/meta/client";
import { encryptToken } from "@/lib/meta/oauth";
import {
  checkPreparation,
  preparePublication,
  PublicationRejectedError,
  PublicationTransientError,
  publishPrepared,
  verifyPublication,
  type PublicationInput,
} from "@/lib/scheduler/provider";
import { ALL_UNIFIED_PERMISSIONS, fakeMeta } from "./helpers/fake-meta";

const meta = fakeMeta();
let account: ProviderAccount;

beforeEach(() => {
  vi.stubEnv("ENCRYPTION_KEY", "a".repeat(64));
  vi.stubEnv("META_UNIFIED_GRAPH_API_VERSION", "");
  vi.stubGlobal("fetch", vi.fn(meta.fetch));
  meta.state.reset();
  meta.state.accounts.set("ig1", { id: "ig1", username: "shop", followers: 1200 });
  meta.state.tokens.set("token", { permissions: ALL_UNIFIED_PERMISSIONS, accounts: ["ig1"] });
  meta.state.media.set("post1", {
    owner: "ig1",
    comments: [{ id: "c1", text: "guide", timestamp: new Date().toISOString(), from: { id: "fan" } }],
  });
  meta.state.followers.set("fan", true);
  account = {
    provider: "META", workspaceId: "ws", zernioAccountId: null, zernioConnectionId: null,
    platformUserId: "ig1", accessToken: encryptToken("token"), metaLogin: "UNIFIED",
  };
});
afterEach(() => vi.unstubAllGlobals());

describe("an account connected through Unified Login", () => {
  it("answers a comment with a DM, a button and a public reply", async () => {
    const context = await createInstagramContext(account);
    const to = { context, instagramAccountId: "ig1", commentId: "c1", postId: "post1" };
    await sendPrivateReply({ ...to, message: "Here" });
    await sendPrivateReplyWithButton({ ...to, text: "Want it?", buttonTitle: "Yes", payload: "reveal:a1:open" });
    await sendDirectMessageWithButton({
      context, instagramAccountId: "ig1", userId: "fan", text: "Follow first", buttonTitle: "Done", payload: "followcheck:a1",
    });
    await sendCommentReply({ context, commentId: "c1", postId: "post1", message: "Sent!" });
    expect(meta.state.messages.map((m) => m.recipient)).toEqual([
      { comment_id: "c1" }, { comment_id: "c1" }, { id: "fan" },
    ]);
    expect(JSON.stringify(meta.state.messages[1].message)).toContain('"payload":"reveal:a1:open"');
    expect(meta.state.replies).toEqual([{ commentId: "c1", message: "Sent!" }]);
  });

  it("checks follows, and says it does not know when Meta will not tell", async () => {
    const context = await createInstagramContext(account);
    const check = () => getUserFollowStatus({ context, recipientId: "fan" });
    expect(await check()).toBe(true);
    meta.state.followers.set("fan", false);
    expect(await check()).toBe(false);
    meta.state.followers.clear();
    expect(await check()).toBeNull();
  });

  it("reads the profile, posts, comments, inbox and insights by the account's own ID", async () => {
    const context = await createInstagramContext(account);
    expect(await getUserInfo({ context })).toMatchObject({ username: "shop", followers_count: 1200 });
    expect(await getUserMedia({ context })).toMatchObject([{ id: "post1" }]);
    expect(await getRecentMediaComments({ context, mediaId: "post1", sinceMs: 0 })).toMatchObject([{ id: "c1" }]);
    expect(await getConversations({ context, igUserId: "ig1" })).toMatchObject([{ id: "conversation-1" }]);
    expect(await getMediaInsights({ context, mediaId: "post1", metrics: ["views"] })).toMatchObject({ views: 7 });
    // On this host `/me` is the business, not the Instagram account.
    expect(meta.state.calls.filter((c) => c.path.startsWith("/me"))).toEqual([]);
  });

  it("tells an expired token and a rate limit apart", async () => {
    const context = await createInstagramContext(account);
    meta.state.tokens.get("token")!.expired = true;
    await expect(getUserInfo({ context })).rejects.toBeInstanceOf(TokenExpiredError);
    meta.state.fail = () => ({ code: 80002 });
    await expect(getUserInfo({ context })).rejects.toBeInstanceOf(RateLimitError);
  });

  describe("publishing", () => {
    const post = (extra: Partial<PublicationInput> = {}): PublicationInput => ({
      account, platform: "INSTAGRAM", caption: "New guide", operationId: "op",
      media: [{ url: "https://cdn.example.com/a.jpg", mimeType: "image/jpeg" }], ...extra,
    });

    it("publishes a post with collaborators and confirms it", async () => {
      const input = post({ collaborators: ["friend"], aiGenerated: true });
      const container = await preparePublication(input);
      expect(await checkPreparation(input, container)).toBe(true);
      const { remotePostId } = await publishPrepared(input, container);
      expect(await verifyPublication(input, remotePostId)).toMatchObject({ nativePostId: remotePostId });
      expect(meta.state.containers.get(container)!.params).toMatchObject({
        caption: "New guide", collaborators: '["friend"]', is_ai_generated: "true",
      });
      expect(meta.state.published).toHaveLength(1);
    });

    it("asks to reconnect when publishing was not granted, and waits out a rate limit", async () => {
      meta.state.tokens.get("token")!.permissions = ["instagram_basic"];
      await expect(preparePublication(post())).rejects.toBeInstanceOf(PublicationRejectedError);
      meta.state.fail = () => ({ code: 80002 });
      await expect(preparePublication(post())).rejects.toBeInstanceOf(PublicationTransientError);
      expect(meta.state.published).toEqual([]);
    });
  });
});

describe("an account on the original Instagram login", () => {
  it.each(["INSTAGRAM", null] as const)("still talks to graph.instagram.com (%s)", async (metaLogin) => {
    const calls: URL[] = [];
    vi.stubGlobal("fetch", async (input: string | URL) => {
      calls.push(new URL(String(input)));
      return Response.json({ id: "app-scoped", user_id: "ig1", username: "shop", data: [], quota_usage: 0 });
    });
    const old = { ...account, metaLogin };
    const context = await createInstagramContext(old);
    expect(context).toEqual({ provider: "META", accessToken: "token" });
    await getUserInfo({ context });
    await getUserMedia({ context });
    await preparePublication({
      account: old, platform: "INSTAGRAM", caption: "x", operationId: "op",
      media: [{ url: "https://cdn.example.com/a.jpg", mimeType: "image/jpeg" }],
    });
    expect(new Set(calls.map((c) => c.hostname))).toEqual(new Set(["graph.instagram.com"]));
    expect(calls[0].pathname).toMatch(/\/me$/);
    expect(calls[1].pathname).toMatch(/\/me\/media$/);
  });
});
