/**
 * Comment reconciliation (polling safety net).
 *
 * Instagram webhooks are best-effort and never fire for a large class of
 * comments (collapsed "load more" comments, non-follower / low-signal accounts,
 * anything Instagram filters). Those comments are otherwise invisible: never
 * replied to, never DM'd.
 *
 * This sweep is deliberately narrow. For each active campaign it looks only at
 * that campaign's post, only at recent comments, and acts on a comment ONLY when
 * both are true:
 *   1. the comment matches the campaign keyword, and
 *   2. the account owner has not already replied to it.
 * The reply check reads the comment's actual replies on Instagram, so a comment
 * you (or the tool) already answered is skipped — the poll never re-touches
 * handled comments. Each sweep is capped so it can never flood the comment API
 * (which Instagram rate-limits aggressively, error 368).
 *
 * Reads are the scarce part: Zernio allows a workspace 60 requests a minute, and
 * replies and page loads need them too. So a post is read once for all its
 * campaigns, quiet posts are read less often than active ones, and the sweep
 * keeps to a share of the limit (see sweep-schedule.ts and rate-window.ts).
 *
 * It runs on an interval in the worker process because Vercel's free crons only
 * fire once a day. Matching and sending reuse the worker's processComment, so
 * rate limiting and logging behave exactly as for webhook-delivered comments.
 *
 * Known limitation, handled not fixed: comments removed by Instagram's Hidden
 * Words / spam filter may not be returned by the Graph API at all. Disable that
 * filter on the account to widen results.
 */

import { MAX_COMMENT_SEND_ATTEMPTS } from "@/lib/queue/comment-delivery";
import { hasLegacyUnconfirmedDelivery } from "@/lib/instagram/delivery-errors";
import { prisma } from "@/lib/db/client";
import { getDMQueue } from "@/lib/queue/client";
import {
  getRecentMediaComments,
  getUserMedia,
  MetaApiError,
  PermissionError,
  RateLimitError,
  TokenExpiredError,
  type InstagramComment,
} from "@/lib/instagram/provider";
import {
  createInstagramContext,
  type InstagramContext,
} from "@/lib/instagram/provider";
import { ACCOUNT_IDS, ownIds } from "@/lib/instagram/account-ids";
import { matchKeywords } from "@/lib/utils/keyword-matcher";
import {
  noteSweepFailure,
  writeSweepFailures,
} from "@/lib/polling/sweep-failures";
import {
  duePosts,
  forgetPosts,
  readSchedule,
  saveFeed,
  savePostCheck,
} from "@/lib/polling/sweep-schedule";
import { ZernioApiError, ZernioRateLimitError } from "@/lib/zernio/client";
import { failureOf, type ProviderFailure } from "@/lib/provider-errors/failure";
import { takeZernioCalls } from "@/lib/zernio/rate-window";

// Only consider comments from the last few days — older ones are outside
// Instagram's private-reply window anyway, so a DM to them would just fail.
const LOOKBACK_HOURS = Number(process.env.COMMENT_POLL_LOOKBACK_HOURS ?? 72);
// Hard cap on how many new comments a single post can enqueue per check, so
// a viral post drains gradually instead of bursting into the comment API.
const MAX_NEW_PER_SWEEP = Number(process.env.COMMENT_POLL_MAX_PER_SWEEP ?? 30);
// For "any post" campaigns, how many recent posts to scan.
const RECENT_MEDIA_LIMIT = 10;

// How often a new post, or one with recent comments, is checked.
const POLL_INTERVAL_MS = Number(process.env.COMMENT_POLL_INTERVAL_MS ?? 300_000);
// Zernio answers comment reads from a cache for up to 10 minutes, so asking
// again sooner costs a call and finds nothing.
const ZERNIO_CACHE_MS = 10 * 60_000;
// Every other post.
const QUIET_INTERVAL_MS = Number(
  process.env.COMMENT_POLL_QUIET_INTERVAL_MS ?? 30 * 60_000
);
// Zernio also allows only 1,800 comment reads an hour per workspace owner. This
// stays under it however large the per-minute limit is.
const MAX_READS_PER_MINUTE = 24;
// An account's turn ends here, so slow answers cannot hold up the next sweep.
const ACCOUNT_TURN_MS = 45_000;
const AD_MEDIA_MAX_AGE_MS = 5 * 60_000;

/** The part of Zernio's limit the sweep may use, from 1% to 50%. */
export function sweepShare(
  value: string | undefined = process.env.COMMENT_POLL_LIMIT_SHARE
): number {
  const percent = Number(value || 25);
  return percent >= 1 && percent <= 50 ? percent / 100 : 0.25;
}

interface SweepStat {
  campaign: string;
  keywords: string;
  matched: number;
  alreadyReplied: number;
  enqueued: number;
  errors: string[];
}

function errMessage(error: unknown): string {
  if (error instanceof MetaApiError)
    return `Meta ${error.code}: ${error.message}`;
  if (error instanceof Error) return error.message;
  return "Unknown error";
}

/** Asking again soon will not help: the post is gone or access was lost. */
function isLasting(error: unknown): boolean {
  return (
    error instanceof TokenExpiredError ||
    error instanceof PermissionError ||
    (error instanceof ZernioApiError && error.code < 500)
  );
}

function findCampaigns(campaignId?: string) {
  return prisma.automation.findMany({
    // Only Instagram campaigns: this pass polls Instagram comments. A Threads
    // campaign is answered from the Threads webhook, not from here.
    where: { ...(campaignId ? { id: campaignId } : {}), isActive: true, socialAccount: { platform: "INSTAGRAM" } },
    select: {
      id: true,
      name: true,
      createdAt: true,
      scheduledTarget: { select: { post: { select: { createdAt: true } }, nativePostId: true, socialAccountId: true } },
      postId: true,
      matchAnyPost: true,
      matchAnyWord: true,
      keywords: true,
      wholeWordMatch: true,
      publicReplyEnabled: true,
      workspaceId: true,
      socialAccount: {
        select: {
          id: true,
          ...ACCOUNT_IDS,
          username: true,
          accessToken: true,
          metaLogin: true,
          provider: true,
          workspaceId: true,
          zernioAccountId: true,
          zernioConnectionId: true,
        },
      },
    },
  });
}

type Campaign = Awaited<ReturnType<typeof findCampaigns>>[number];

/** One post or ad to read, for every campaign that covers it. */
interface PostToCheck {
  mediaId: string;
  /** When `mediaId` is an ad, the post it was made from. */
  originalMediaId?: string;
  campaigns: Campaign[];
  newestCampaign: number;
}

/** Comments from before this are not the campaign's to answer. */
function campaignStart(campaign: Campaign): number {
  // If the campaign is later manually moved, restore its ordinary lookback.
  const target = campaign.scheduledTarget;
  return target?.socialAccountId === campaign.socialAccount.id && target.nativePostId === campaign.postId
    ? target.post.createdAt.getTime() : campaign.createdAt.getTime();
}

function postsToCheck(
  campaigns: Campaign[],
  adMedia: Map<string, string[]>,
  feed: string[]
): PostToCheck[] {
  const posts = new Map<string, PostToCheck>();
  function add(mediaId: string, campaign: Campaign, originalMediaId?: string) {
    let post = posts.get(mediaId);
    if (!post) {
      post = { mediaId, campaigns: [], newestCampaign: 0 };
      posts.set(mediaId, post);
    }
    post.campaigns.push(campaign);
    post.originalMediaId ??= originalMediaId;
    post.newestCampaign = Math.max(post.newestCampaign, campaign.createdAt.getTime());
  }
  for (const campaign of campaigns) {
    // Which media this campaign covers: its own post, or the recent feed if it
    // matches any post.
    if (campaign.postId) {
      add(campaign.postId, campaign);
      for (const ad of adMedia.get(campaign.postId) ?? [])
        add(ad, campaign, campaign.postId);
    } else if (campaign.matchAnyPost) {
      for (const mediaId of feed) add(mediaId, campaign);
    }
  }
  return [...posts.values()];
}

let knownAds: { at: number; adMedia: Map<string, string[]> } | null = null;

/** Accounts whose provider answered "too many requests", until when. */
const pausedUntil = new Map<string, number>();

/**
 * One sweep: checks the posts that are due, within the sweep's share of the
 * provider's limit. What does not fit stays due and leads the next sweep.
 *
 * With `campaignId` it checks that campaign's post now, whatever the schedule
 * and share say, and throws if it could not. That is used once per scheduled
 * post, to answer comments left before its campaign existed.
 */
export async function reconcileComments(campaignId?: string): Promise<void> {
  const campaigns = await findCampaigns(campaignId);
  const postIds = campaigns.flatMap((c) => (c.postId ? [c.postId] : []));

  let adMedia: Map<string, string[]>;
  if (campaignId) {
    adMedia = await adMediaFor(postIds);
  } else {
    if (!knownAds || Date.now() - knownAds.at >= AD_MEDIA_MAX_AGE_MS)
      knownAds = { at: Date.now(), adMedia: await adMediaFor(postIds) };
    adMedia = knownAds.adMedia;
  }

  const byAccount = new Map<string, Campaign[]>();
  for (const campaign of campaigns) {
    const id = campaign.socialAccount.id;
    byAccount.set(id, [...(byAccount.get(id) ?? []), campaign]);
  }

  // Side by side, so one slow account does not use up the others' time.
  const complete = await Promise.all(
    [...byAccount.values()].map((group) =>
      sweepAccount({ campaigns: group, adMedia, now: Boolean(campaignId) }).catch(
        (error) => {
          noteFailure(group, errMessage(error), failureOf(error));
          return false;
        }
      )
    )
  );
  await writeSweepFailures();
  if (campaignId && complete.includes(false))
    throw new Error("Instagram comment reconciliation needs another attempt.");
}

function noteFailure(
  campaigns: Campaign[],
  error: string,
  failure?: ProviderFailure
) {
  for (const campaign of campaigns)
    noteSweepFailure({
      workspaceId: campaign.workspaceId,
      accountId: campaign.socialAccount.id,
      username: campaign.socialAccount.username,
      campaignId: campaign.id,
      error,
      failure,
    });
}

/** Returns false if something could not be read. */
async function sweepAccount({
  campaigns,
  adMedia,
  now: runNow,
}: {
  campaigns: Campaign[];
  adMedia: Map<string, string[]>;
  now: boolean;
}): Promise<boolean> {
  const account = campaigns[0].socialAccount;
  const startedAt = Date.now();
  if (!runNow && (pausedUntil.get(account.id) ?? 0) > startedAt) return true;

  const activeInterval =
    account.provider === "ZERNIO"
      ? Math.max(POLL_INTERVAL_MS, ZERNIO_CACHE_MS)
      : POLL_INTERVAL_MS;
  const quietInterval = Math.max(QUIET_INTERVAL_MS, activeInterval);
  const schedule = await readSchedule(account.id);
  const anyPost = campaigns.filter((c) => !c.postId && c.matchAnyPost);
  let feed = schedule.feed?.ids ?? [];
  const readFeed =
    anyPost.length > 0 &&
    (runNow || !schedule.feed || startedAt - schedule.feed.at >= activeInterval);

  function due() {
    const posts = postsToCheck(campaigns, adMedia, feed);
    return runNow ? posts : duePosts(posts, schedule.posts, startedAt);
  }
  if (!readFeed && due().length === 0) return true;

  let context: InstagramContext;
  try {
    context = await createInstagramContext(account);
  } catch {
    noteFailure(campaigns, "Failed to decrypt access token");
    return false;
  }

  const mayCall = async (finishing: boolean) =>
    runNow ||
    context.provider !== "ZERNIO" ||
    (await takeZernioCalls({
      apiKey: context.apiKey,
      purpose: "comment-sweep",
      main: 1,
      share: sweepShare(),
      maxPerMinute: MAX_READS_PER_MINUTE,
      finishing,
    })) === null;

  /** Logs the failure. Returns true when the account must stop for now. */
  function failed(error: unknown, affected: Campaign[], what: string): boolean {
    noteFailure(affected, `${what}: ${errMessage(error)}`, failureOf(error));
    if (!(error instanceof RateLimitError)) return false;
    const wait =
      error instanceof ZernioRateLimitError
        ? (error.retryAfterMs ?? 60_000)
        : POLL_INTERVAL_MS;
    pausedUntil.set(account.id, Date.now() + wait);
    return true;
  }

  let complete = true;
  if (readFeed) {
    if (!(await mayCall(false))) return true;
    try {
      const media = await getUserMedia({ context, limit: RECENT_MEDIA_LIMIT });
      feed = media.map((m) => m.id);
    } catch (error) {
      complete = false;
      if (failed(error, anyPost, "Media list")) return false;
    }
    await saveFeed(account.id, feed);
  }

  if (!runNow) {
    const covered = new Set(
      postsToCheck(campaigns, adMedia, feed).map((post) => post.mediaId)
    );
    await forgetPosts(
      account.id,
      [...schedule.posts.keys()].filter((id) => !covered.has(id))
    );
  }

  for (const post of due()) {
    if (!runNow && Date.now() - startedAt > ACCOUNT_TURN_MS) break;
    if (!(await mayCall(false))) break;

    const lookback = Date.now() - LOOKBACK_HOURS * 60 * 60 * 1000;
    const sinceMs = Math.max(
      lookback,
      Math.min(...post.campaigns.map(campaignStart))
    );
    const checkedAt = Date.now();
    let readAll = true;
    let comments: InstagramComment[];
    try {
      comments = await getRecentMediaComments({
        context,
        mediaId: post.mediaId,
        sinceMs,
        mayReadMore: async () => (readAll = await mayCall(true)),
      });
    } catch (error) {
      complete = false;
      if (failed(error, post.campaigns, `Comments ${post.mediaId}`)) break;
      await savePostCheck(account.id, post.mediaId, {
        at: checkedAt,
        every: isLasting(error) ? quietInterval : activeInterval,
      });
      continue;
    }

    const more = await answerComments(post, comments);
    const active = comments.length > 0 || sinceMs > lookback;
    await savePostCheck(account.id, post.mediaId, {
      at: checkedAt,
      every:
        more || !readAll
          ? POLL_INTERVAL_MS
          : active
            ? activeInterval
            : quietInterval,
    });
    if (!readAll) break;
  }
  return complete;
}

/**
 * Queues the comments that still need an answer from one of the post's
 * campaigns, each once: the worker matches it against all of them. Returns true
 * if the cap left some for later.
 */
async function answerComments(
  post: PostToCheck,
  comments: InstagramComment[]
): Promise<boolean> {
  const { mediaId, campaigns } = post;
  const account = campaigns[0].socialAccount;
  const ownerUsername = account.username.trim().toLowerCase();
  const isOwnAuthor = (author: InstagramComment["from"]) =>
    (author !== undefined && ownIds(account).includes(author.id)) ||
    (Boolean(ownerUsername) && author?.username?.trim().toLowerCase() === ownerUsername);
  const stat: SweepStat = {
    campaign: campaigns.map((c) => c.name).join(", "),
    keywords: campaigns
      .map((c) => (c.matchAnyWord ? "(any word)" : c.keywords.join(",")))
      .join("; "),
    matched: 0,
    alreadyReplied: 0,
    enqueued: 0,
    errors: [],
  };

  // Keep only comments that (a) aren't the account's own, (b) match the keyword
  // of a campaign that existed by then, and (c) have no reply from the account
  // owner yet.
  const needsAction = comments.flatMap((comment) => {
    if (!comment.from?.id || isOwnAuthor(comment.from)) return [];
    const matching = campaigns.filter(
      (campaign) =>
        !(Date.parse(comment.timestamp) < campaignStart(campaign)) &&
        (campaign.matchAnyWord ||
          matchKeywords(
            comment.text ?? "",
            campaign.keywords,
            campaign.wholeWordMatch
          ).matched)
    );
    if (matching.length === 0) return [];
    stat.matched += 1;
    if ((comment.replies?.data ?? []).some((r) => isOwnAuthor(r.from))) {
      stat.alreadyReplied += 1;
      return [];
    }
    return [{ comment, matching }];
  });
  if (needsAction.length === 0) return false;

  // Second guard against races: skip comments the campaigns have already fully
  // handled. "Fully handled" depends on the campaign: if it posts a public
  // reply, the completion signal is publicReplySentAt (a DM alone is not
  // enough — the reply still has to land); otherwise a SENT DM is enough. This
  // is what lets a comment whose DM sent but whose public reply failed come
  // back and retry the reply.
  const logs = await prisma.deliveryLog.findMany({
    where: {
      automationId: { in: campaigns.map((c) => c.id) },
      commentId: { in: needsAction.map(({ comment }) => comment.id) },
    },
    select: {
      automationId: true,
      commentId: true, status: true, attempts: true, errorMessage: true,
      deliveryUnconfirmed: true, dmStoppedAt: true, publicReplySentAt: true,
      publicReplyDeliveryUnconfirmed: true,
    },
  });
  const isHandled = (campaign: Campaign, commentId: string) => {
    const log = logs.find(
      (l) => l.automationId === campaign.id && l.commentId === commentId
    );
    if (!log) return false;
    const dmStopped = log.status === "SENT" || log.status === "SKIPPED_PLAN_LIMIT" ||
      log.deliveryUnconfirmed || log.dmStoppedAt || log.attempts >= MAX_COMMENT_SEND_ATTEMPTS ||
      (log.status === "FAILED" && hasLegacyUnconfirmedDelivery(log.errorMessage));
    const replyStopped = !campaign.publicReplyEnabled ||
      log.publicReplySentAt || log.publicReplyDeliveryUnconfirmed;
    return Boolean(dmStopped) && Boolean(replyStopped);
  };

  // Oldest first, so whoever commented earliest gets answered first, capped.
  const fresh = needsAction
    .filter(({ comment, matching }) =>
      matching.some((campaign) => !isHandled(campaign, comment.id))
    )
    .map(({ comment }) => comment)
    .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));

  const queue = getDMQueue();
  for (const c of fresh.slice(0, MAX_NEW_PER_SWEEP)) {
    // No deterministic jobId here: a retained completed/failed job from an
    // earlier sweep would otherwise be treated as a duplicate and silently
    // drop this add, so the comment would never be retried. Dedup is handled
    // above and by the worker's atomic, durable per-leg claims. Send attempts
    // are counted in DmLog across jobs, so a sweep cannot reset the budget.
    await queue.add("process-comment", {
      instagramAccountId: account.platformUserId,
      accountConnectionId: account.id,
      commentId: c.id,
      commentText: c.text ?? "",
      commenterId: c.from!.id,
      commenterName: c.from?.username,
      mediaId,
      // When the sweep is looking at an ad, the campaign is bound to the post
      // the ad was made from: without this the worker matches nothing and
      // drops the comment, so the sweep would enqueue it again every time
      // and never deliver it.
      originalMediaId: post.originalMediaId,
      source: "POLLING",
    });
    stat.enqueued += 1;
  }
  if (stat.enqueued > 0) await recordSweep(campaigns[0].workspaceId, stat);
  return fresh.length > MAX_NEW_PER_SWEEP;
}

/**
 * Ad copies of each post, as seen in webhooks already received.
 *
 * Asked once per sweep for every campaign's post together. The ids live inside
 * the JSON payload, so each call reads the whole WebhookEvent table; asking per
 * campaign meant hundreds of full reads every sweep.
 *
 * Boosting a post gives it a second media id: comments left on the ad arrive
 * with the ad's `media.id` and the post's id in `original_media_id`. The sweep
 * would otherwise only ever look at the post itself, so a comment Meta fails to
 * deliver on the ad is lost for good — exactly the case this safety net exists
 * for, and the one where volume is highest.
 *
 * The ad ids are recovered from the webhooks themselves rather than from the
 * ads API, which would need ads_management on top of the permissions the app
 * already asks for. The trade-off: an ad becomes visible to the sweep only once
 * a single comment on it has arrived. That is enough for the failure being
 * covered here, where some webhooks arrive and others do not.
 */
export async function adMediaFor(
  postIds: string[]
): Promise<Map<string, string[]>> {
  const adMedia = new Map<string, string[]>();
  if (postIds.length === 0) return adMedia;
  try {
    const rows = await prisma.$queryRaw<
      { postId: string; mediaId: string | null }[]
    >`
      SELECT DISTINCT change->'value'->'media'->>'original_media_id' AS "postId",
             change->'value'->'media'->>'id' AS "mediaId"
      FROM "WebhookEvent" w,
           jsonb_array_elements(w.payload::jsonb->'entry') entry,
           jsonb_array_elements(entry->'changes') change
      WHERE change->>'field' = 'comments'
        AND change->'value'->'media'->>'original_media_id' = ANY(${postIds}::text[])
        AND w."createdAt" > now() - interval '90 days'
    `;
    for (const { postId, mediaId } of rows) {
      if (!mediaId || mediaId === postId) continue;
      adMedia.set(postId, [...(adMedia.get(postId) ?? []), mediaId]);
    }
  } catch {
    // A failure here must not stop the sweep: the posts themselves are still checked.
  }
  return adMedia;
}

/** Logs a sweep that queued comments. Failures go through sweep-failures. */
async function recordSweep(
  workspaceId: string,
  stat: SweepStat
): Promise<void> {
  await prisma.operationalEvent
    .create({
      data: {
        workspaceId,
        source: "SYSTEM",
        level: stat.errors.length > 0 ? "WARNING" : "INFO",
        message: `Comment sweep "${stat.campaign}" [${stat.keywords}]: ${stat.enqueued} enqueued, ${stat.matched} matched, ${stat.alreadyReplied} already replied`,
        payload: { ...stat },
      },
    })
    .catch(() => {});
}
