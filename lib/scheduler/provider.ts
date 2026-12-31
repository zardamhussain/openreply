import { setTimeout as pause } from "node:timers/promises";
import { getMetaGraphApiVersion } from "@/lib/env";
import type { ProviderAccount } from "@/lib/instagram/context";
import { retryAfterMs } from "@/lib/posts/retry-after";
import {
  RateLimitError,
  TokenExpiredError,
  unifiedGraphBase,
} from "@/lib/meta/client";
import { decryptToken } from "@/lib/meta/oauth";
import { createZernioContext } from "@/lib/zernio/context";
import { zernioRequest, ZernioApiError, ZernioDuplicateError } from "@/lib/zernio/client";
import {
  publicMediaUrl,
  supportsAiLabel,
  youtubeTitle,
  youtubeVisibility,
  type PublicationPlatform,
  type TrialGraduationStrategy,
} from "./media";

type Connection = { account: ProviderAccount; platform: PublicationPlatform };
export type PublicationInput = Connection & {
  caption: string;
  media: { url: string; mimeType: string; thumbnailUrl?: string | null }[];
  operationId: string;
  scheduledAt?: Date | null;
  /** Show the platform's own AI label. Destinations without one publish without it. */
  aiGenerated?: boolean;
  /** Instagram only: up to 3 collaborator usernames (without leading @). */
  collaborators?: string[];
  /** Instagram Reels only: Trial Reel graduation strategy. */
  trialGraduationStrategy?: TrialGraduationStrategy | null;
  /** YouTube only. The description is `caption`. */
  video?: {
    title?: string | null;
    visibility?: string | null;
    categoryId?: string | null;
    madeForKids?: boolean | null;
    syntheticMedia?: boolean | null;
  };
};
export class PublicationRejectedError extends Error {}
/** The provider has the same content already, so this post was not accepted. */
export class PublicationDuplicateError extends PublicationRejectedError {}
/** The provider did not answer, so nothing is known about the post. */
export class RemoteUnreachableError extends Error {}
export class PublicationFailedError extends PublicationRejectedError {}
export class PublicationCancelledError extends Error {}
export class PublicationTransientError extends Error {
  constructor(
    message: string,
    public retryAfterMs?: number,
  ) {
    super(message);
  }
}
export class PublicationRateLimitError extends PublicationTransientError {}
function platformName(input: Connection) {
  if (input.platform === "YOUTUBE") return "youtube";
  return input.platform === "INSTAGRAM" ? "instagram" : "threads";
}
function zernio(input: Connection) {
  return createZernioContext({
    ...input.account,
    platform: platformName(input),
  });
}
function accountPath(input: Connection) {
  return encodeURIComponent(input.account.platformUserId);
}
async function graph<T>(
  input: Connection,
  path: string,
  params: Record<string, string>,
  method: "GET" | "POST" = "GET",
) {
  const base =
    input.platform === "THREADS"
      ? "https://graph.threads.com/v1.0/"
      : input.account.metaLogin === "UNIFIED"
        ? unifiedGraphBase() + "/"
        : "https://graph.instagram.com/" + getMetaGraphApiVersion() + "/";
  const url = new URL(base + path);
  const form = new URLSearchParams(params);
  if (method === "GET") url.search = form.toString();
  const response = await fetch(url, {
    method,
    headers: {
      Authorization: "Bearer " + decryptToken(input.account.accessToken),
    },
    body: method === "POST" ? form : undefined,
    redirect: "error",
    signal: AbortSignal.timeout(30000),
    cache: "no-store",
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || payload?.error) {
    const code = Number(payload?.error?.code) || response.status;
    if (
      response.status === 429 ||
      response.status >= 500 ||
      payload?.error?.is_transient ||
      [1, 2, 4, 17, 32, 613, 80002].includes(code)
    ) {
      const retry = retryAfterMs(response.headers.get("retry-after"));
      const RetryError =
        response.status === 429
          ? PublicationRateLimitError
          : PublicationTransientError;
      throw new RetryError(
        "Provider temporarily unavailable (code " + code + ").",
        retry,
      );
    }
    if ([10, 190, 200, 401, 403].includes(code))
      throw new PublicationRejectedError(
        "Reconnect this account and grant content publishing permission.",
      );
    throw new PublicationRejectedError(
      "Provider rejected the request (code " +
        code +
        "). Check the media and account settings.",
    );
  }
  if (!payload)
    throw new PublicationTransientError("Provider response was incomplete.");
  return payload as T;
}
export async function validatePublishingCapability(input: Connection) {
  if (input.account.provider === "ZERNIO") {
    const ctx = await zernio(input);
    const health = await zernioRequest<{
      accounts: { accountId: string; platform: string; canPost: boolean }[];
    }>({
      apiKey: ctx.apiKey,
      path: "/accounts/health?platform=" + ctx.platform,
    });
    if (
      !health.accounts.some(
        (a) =>
          a.accountId === ctx.accountId &&
          a.platform === ctx.platform &&
          a.canPost,
      )
    )
      throw new PublicationRejectedError(
        "Reconnect this account in Zernio with publishing enabled.",
      );
  } else {
    const quota =
      input.platform === "INSTAGRAM"
        ? "content_publishing_limit"
        : "threads_publishing_limit";
    await graph(input, accountPath(input) + "/" + quota, {
      fields: "quota_usage",
    });
  }
}
function wantsAiLabel(input: PublicationInput) {
  return (
    input.aiGenerated === true &&
    supportsAiLabel(input.platform, input.account.provider)
  );
}
function publicationMediaUrls(input: PublicationInput) {
  try {
    return input.media.map((asset) => publicMediaUrl(asset.url));
  } catch {
    throw new PublicationRejectedError(
      "Edit this post and replace its media with public HTTPS links before publishing.",
    );
  }
}
function mediaParams(
  input: PublicationInput,
  urls: string[],
  index: number,
  child: boolean,
) {
  const asset = input.media[index];
  if (!asset) return { media_type: "TEXT" };
  const video = asset.mimeType === "video/mp4";
  const params: Record<string, string> = {
    [video ? "video_url" : "image_url"]: urls[index],
  };
  if (input.platform === "THREADS")
    params.media_type = video ? "VIDEO" : "IMAGE";
  else if (video) params.media_type = child ? "VIDEO" : "REELS";
  if (params.media_type === "REELS" && asset.thumbnailUrl) params.cover_url = publicMediaUrl(asset.thumbnailUrl);
  if (child) params.is_carousel_item = "true";
  return params;
}
function requireId(id: unknown) {
  if (typeof id !== "string" || !id.length)
    throw new PublicationTransientError(
      "Provider returned no publication identifier.",
    );
  return id;
}
export async function preparePublication(
  input: PublicationInput,
  preparedChildren: string[] = [],
  checkpoint?: (ids: string[]) => Promise<void>,
): Promise<string> {
  const urls = publicationMediaUrls(input);
  await validatePublishingCapability(input);
  if (input.account.provider === "ZERNIO") return input.operationId;
  const ig = input.platform === "INSTAGRAM";
  const path = accountPath(input) + (ig ? "/media" : "/threads");
  const make = async (params: Record<string, string>) =>
    requireId((await graph<{ id: string }>(input, path, params, "POST")).id);
  let params: Record<string, string>;
  if (input.media.length > 1) {
    const children = [...preparedChildren];
    for (let i = children.length; i < input.media.length; i++) {
      children.push(await make(mediaParams(input, urls, i, true)));
      await checkpoint?.([...children]);
    }
    let pending = children;
    const deadline = Date.now() + 120000;
    while (pending.length) {
      const ready = await Promise.all(
        pending.map((id) => checkPreparation(input, id)),
      );
      pending = pending.filter((_, index) => !ready[index]);
      if (!pending.length) break;
      if (Date.now() >= deadline)
        throw new PublicationTransientError(
          "Carousel media is still processing.",
        );
      await pause(60000);
    }
    params = { media_type: "CAROUSEL", children: children.join(",") };
  } else params = mediaParams(input, urls, 0, false);
  if (input.caption) params[ig ? "caption" : "text"] = input.caption;
  if (ig && input.collaborators?.length) {
    params.collaborators = JSON.stringify(input.collaborators);
  }
  if (ig && params.media_type === "REELS" && input.trialGraduationStrategy) {
    params.trial_params = JSON.stringify({
      graduation_strategy: input.trialGraduationStrategy,
    });
  }
  // Set on the post's own container only: Meta rejects it on carousel items.
  if (wantsAiLabel(input))
    params[ig ? "is_ai_generated" : "is_made_with_ai"] = "true";
  return make(params);
}
export async function checkPreparation(
  input: PublicationInput,
  containerId: string,
) {
  if (input.account.provider === "ZERNIO") return true;
  const field = input.platform === "INSTAGRAM" ? "status_code" : "status";
  const status = (
    await graph<Record<string, string>>(
      input,
      encodeURIComponent(containerId),
      { fields: field },
    )
  )[field];
  if (["ERROR", "EXPIRED"].includes(status))
    throw new PublicationRejectedError(
      "Media container " +
        status.toLowerCase() +
        ". Check the file format and media URL.",
    );
  if (status === "PUBLISHED")
    throw new PublicationTransientError(
      "Container already published. Reconcile the original publication.",
    );
  return status === "FINISHED";
}
type RemoteTarget = {
  platform: string;
  accountId: string | { _id: string };
  status: string;
  platformPostId?: string;
  platformPostUrl?: string;
  publishedAt?: string;
};
type RemotePost = {
  _id: string;
  status: string;
  externalId?: string;
  platforms: RemoteTarget[];
  scheduledFor?: string;
};
function matchingTarget(
  post: RemotePost,
  ctx: { accountId: string; platform: string },
) {
  return post.platforms.find(
    (t) =>
      t.platform === ctx.platform &&
      (typeof t.accountId === "string" ? t.accountId : t.accountId?._id) ===
        ctx.accountId,
  );
}
export async function publishPrepared(
  input: PublicationInput,
  containerId: string,
) {
  const urls = publicationMediaUrls(input);
  if (input.account.provider === "ZERNIO") {
    const ctx = await zernio(input);
    const youtube = input.platform === "YOUTUBE";
    const mediaItems = input.media.map((m, index) => ({
      type: m.mimeType === "video/mp4" ? "video" : "image",
      url: urls[index],
      ...(input.platform === "INSTAGRAM" && input.media.length === 1 &&
        m.mimeType === "video/mp4" && m.thumbnailUrl
        ? { instagramThumbnail: publicMediaUrl(m.thumbnailUrl) } : {}),
      // YouTube calls the custom cover `thumbnail` on the media item.
      ...(youtube && m.mimeType === "video/mp4" && m.thumbnailUrl
        ? { thumbnail: publicMediaUrl(m.thumbnailUrl) } : {}),
    }));
    const aiLabel = wantsAiLabel(input);
    const metaPlatformData = {
      ...(aiLabel ? { isAiGenerated: true } : {}),
      ...(input.platform === "INSTAGRAM"
        ? {
            ...(input.collaborators?.length
              ? { collaborators: input.collaborators }
              : {}),
            ...(input.trialGraduationStrategy &&
            input.media.length === 1 &&
            input.media[0]?.mimeType === "video/mp4"
              ? {
                  trialParams: {
                    graduationStrategy: input.trialGraduationStrategy,
                  },
                }
              : {}),
          }
        : {}),
    };
    const response = await zernioRequest<{
      post?: RemotePost;
      postId?: string;
    }>({
      apiKey: ctx.apiKey,
      path: "/posts",
      method: "POST",
      idempotencyKey: input.operationId,
      body: {
        content: input.caption,
        mediaItems,
        externalId: input.operationId,
        platforms: [
          {
            platform: ctx.platform,
            accountId: ctx.accountId,
            ...(youtube
              ? {
                  platformSpecificData: {
                    title: youtubeTitle(input.video?.title, input.caption),
                    visibility: youtubeVisibility(input.video?.visibility),
                    ...(input.video?.categoryId
                      ? { categoryId: input.video.categoryId }
                      : {}),
                    // Sent explicitly: YouTube may block views until this is set.
                    madeForKids: input.video?.madeForKids === true,
                    ...(aiLabel || input.video?.syntheticMedia
                      ? { containsSyntheticMedia: true }
                      : {}),
                  },
                }
              : Object.keys(metaPlatformData).length > 0
                ? { platformSpecificData: metaPlatformData }
                : {}),
          },
        ],
        ...(input.scheduledAt && input.scheduledAt.getTime() > Date.now()
          ? { scheduledFor: input.scheduledAt.toISOString() }
          : { publishNow: true }),
      },
    }).catch(async (error) => {
      if (error instanceof ZernioDuplicateError) {
        // An earlier request for this same post may be what Zernio already has.
        const own = await resolveUnknownPublication(input, input.operationId);
        if (own) return { postId: own.remotePostId, post: undefined };
        throw new PublicationDuplicateError(
          "Zernio did not accept this post, because the same text and media are already scheduled for this account or were posted to it within the last 24 hours. Change the text or media, or retry after 24 hours.",
        );
      }
      if (error instanceof RateLimitError)
        throw new PublicationRateLimitError(
          "Zernio rate limit reached.",
          "retryAfterMs" in error && typeof error.retryAfterMs === "number"
            ? error.retryAfterMs
            : undefined,
        );
      if (error instanceof TokenExpiredError)
        throw new PublicationRejectedError("Reconnect this Zernio account.");
      if (
        error instanceof ZernioApiError &&
        [400, 402, 403, 413, 422].includes(error.code)
      )
        throw new PublicationRejectedError(
          "Zernio rejected this post (HTTP " +
            error.code +
            "). Check the account and media requirements.",
        );
      throw error;
    });
    return { remotePostId: requireId(response.post?._id ?? response.postId) };
  }
  const path =
    accountPath(input) +
    (input.platform === "INSTAGRAM" ? "/media_publish" : "/threads_publish");
  return {
    remotePostId: requireId(
      (
        await graph<{ id: string }>(
          input,
          path,
          { creation_id: containerId },
          "POST",
        )
      ).id,
    ),
  };
}
export async function verifyPublication(
  input: PublicationInput,
  remotePostId: string,
): Promise<{
  nativePostId: string;
  permalink: string;
  publishedAt?: Date;
} | null> {
  if (input.account.provider === "ZERNIO") {
    const ctx = await zernio(input);
    const { post } = await zernioRequest<{ post: RemotePost }>({
      apiKey: ctx.apiKey,
      path: "/posts/" + encodeURIComponent(remotePostId),
    });
    const target = matchingTarget(post, ctx);
    if (
      post._id !== remotePostId ||
      !target ||
      (post.externalId && post.externalId !== input.operationId)
    )
      throw new PublicationRejectedError(
        "Zernio post does not match the intended account or operation.",
      );
    if (target.status === "failed" || post.status === "failed")
      throw new PublicationFailedError(
        "Zernio reported publication failure. Review the target in Zernio.",
      );
    if (target.status === "cancelled" || post.status === "cancelled")
      throw new PublicationCancelledError("Zernio cancelled this publication.");
    if (
      target.status !== "published" ||
      !target.platformPostId ||
      !target.platformPostUrl
    )
      return null;
    return {
      nativePostId: target.platformPostId,
      permalink: safePermalink(target.platformPostUrl, input.platform),
      ...publicationTime(target.publishedAt),
    };
  }
  const ig = input.platform === "INSTAGRAM";
  const post = await graph<{
    id: string;
    permalink?: string;
    owner?: { id: string };
    username?: string;
    timestamp?: string;
  }>(input, encodeURIComponent(remotePostId), {
    fields: ig
      ? "id,permalink,owner,timestamp"
      : "id,permalink,username,timestamp",
  });
  if (post.id !== remotePostId || !post.permalink) return null;
  if (ig) {
    if (post.owner?.id !== input.account.platformUserId)
      throw new PublicationRejectedError(
        "Instagram post owner does not match this account.",
      );
  } else {
    const me = await graph<{ id: string; username: string }>(input, "me", {
      fields: "id,username",
    });
    if (
      me.id !== input.account.platformUserId ||
      !me.username ||
      me.username !== post.username
    )
      throw new PublicationRejectedError(
        "Threads post owner does not match this account.",
      );
  }
  return {
    nativePostId: post.id,
    permalink: safePermalink(post.permalink, input.platform),
    ...publicationTime(post.timestamp),
  };
}
function publicationTime(raw?: string) {
  const time = Date.parse(raw ?? "");
  return Number.isFinite(time) ? { publishedAt: new Date(time) } : {};
}
function safePermalink(raw: string, platform: PublicationPlatform) {
  const url = new URL(raw);
  // YouTube Shorts and videos both resolve on youtube.com.
  const hosts =
    platform === "INSTAGRAM"
      ? ["instagram.com"]
      : platform === "YOUTUBE"
        ? ["youtube.com", "youtu.be"]
        : ["threads.net", "threads.com"];
  if (
    url.protocol !== "https:" ||
    !hosts.includes(url.hostname.replace(/^www\./, ""))
  )
    throw new Error("Provider returned an invalid post permalink.");
  return url.href;
}
export async function resolveUnknownPublication(
  input: PublicationInput,
  containerId: string | null,
) {
  if (!containerId) return null;
  if (input.account.provider !== "ZERNIO") {
    const field = input.platform === "INSTAGRAM" ? "status_code" : "status";
    const state = await graph<Record<string, string>>(
      input,
      encodeURIComponent(containerId),
      { fields: field },
    );
    if (["ERROR", "EXPIRED"].includes(state[field])) {
      throw new PublicationFailedError(
        "The provider confirmed the unpublished container failed or expired.",
      );
    }
    // PUBLISHED confirms delivery, but this endpoint exposes the container ID only.
    // Matching caption/time to a native ID could attach automation to a different post.
    return null;
  }
  const ctx = await zernio(input);
  const { posts } = await zernioRequest<{ posts: RemotePost[] }>({
    apiKey: ctx.apiKey,
    path: "/posts?externalId=" + encodeURIComponent(input.operationId),
  });
  const matches = posts.filter(
    (p) => p.externalId === input.operationId && matchingTarget(p, ctx),
  );
  return matches.length === 1
    ? { remotePostId: requireId(matches[0]._id) }
    : null;
}
export async function cancelRemotePublication(
  account: ProviderAccount & { platform: PublicationPlatform },
  remotePostId: string,
) {
  if (account.provider !== "ZERNIO")
    throw new Error("Remote scheduling requires a Zernio connection.");
  const ctx = await zernio({ account, platform: account.platform });
  const path = "/posts/" + encodeURIComponent(remotePostId);
  const { post } = await zernioRequest<{ post: RemotePost }>({
    apiKey: ctx.apiKey,
    path,
  }).catch((error) => {
    if (error instanceof RateLimitError || (error instanceof ZernioApiError && error.code >= 500))
      throw new RemoteUnreachableError("Zernio did not answer.");
    throw error;
  });
  if (
    post._id !== remotePostId ||
    post.platforms.length !== 1 ||
    !matchingTarget(post, ctx)
  )
    throw new Error("Remote scheduling account mismatch.");
  // Keeping a draft makes cancellation recoverable after a database rollback or lost response.
  // Zernio allows DELETE on a publishing post, including an in-flight delivery; updating
  // to draft instead gives us a state-checked response and preserves reconciliation evidence.
  if (post.status === "draft") return;
  if (
    post.status !== "scheduled" ||
    !(Date.parse(post.scheduledFor ?? "") > Date.now())
  )
    throw new Error(
      "The remote post is no longer scheduled. Refresh its publication status.",
    );
  const result = await zernioRequest<{ post: RemotePost }>({
    apiKey: ctx.apiKey,
    path,
    method: "PUT",
    body: { isDraft: true },
  });
  if (result.post?._id !== remotePostId || result.post.status !== "draft")
    throw new Error("Zernio has not confirmed removal from its schedule.");
}

/** Where a post stands at Zernio, read before a switch hands it back. */
export async function readRemoteSchedule(
  account: ProviderAccount & { platform: PublicationPlatform },
  remotePostId: string,
): Promise<{
  state: "draft" | "scheduled" | "gone" | "other";
  /** The post belongs to the account as it is connected now. */
  ours: boolean;
}> {
  const ctx = await zernio({ account, platform: account.platform });
  try {
    const { post } = await zernioRequest<{ post: RemotePost }>({
      apiKey: ctx.apiKey,
      path: "/posts/" + encodeURIComponent(remotePostId),
    });
    if (post?._id !== remotePostId)
      throw new Error("Zernio returned a different post.");
    return {
      state:
        post.status === "draft" || post.status === "scheduled"
          ? post.status
          : "other",
      ours: post.platforms.length === 1 && !!matchingTarget(post, ctx),
    };
  } catch (error) {
    if (error instanceof ZernioApiError && error.code === 404)
      return { state: "gone", ours: false };
    throw error;
  }
}

/**
 * Put a draft back on Zernio's schedule. It stays one post there, so this can
 * be repeated without publishing twice. A time that has passed is published at
 * Zernio's next run. False means Zernio refused. That does not say where the
 * post stands: an earlier request may have scheduled or published it already.
 */
export async function restoreRemoteSchedule(
  account: ProviderAccount & { platform: PublicationPlatform },
  remotePostId: string,
  scheduledAt: Date,
): Promise<boolean> {
  const ctx = await zernio({ account, platform: account.platform });
  try {
    const { post } = await zernioRequest<{ post: RemotePost }>({
      apiKey: ctx.apiKey,
      path: "/posts/" + encodeURIComponent(remotePostId),
      method: "PUT",
      body: { isDraft: false, scheduledFor: scheduledAt.toISOString() },
    });
    if (post?._id !== remotePostId)
      throw new Error("Zernio returned a different post.");
    return post.status !== "draft";
  } catch (error) {
    if (error instanceof ZernioApiError && [400, 404, 409, 422].includes(error.code))
      return false;
    throw error;
  }
}

/** True only when Zernio answers that it has no post for this operation. */
export async function isMissingAtZernio(input: PublicationInput) {
  const ctx = await zernio(input);
  const { posts } = await zernioRequest<{ posts: RemotePost[] }>({
    apiKey: ctx.apiKey,
    path: "/posts?externalId=" + encodeURIComponent(input.operationId),
  });
  return Array.isArray(posts) && posts.length === 0;
}
