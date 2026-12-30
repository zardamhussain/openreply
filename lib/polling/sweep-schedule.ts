/**
 * When the comment sweep last checked each post, and which posts are due.
 *
 * Kept in Redis so a restart carries on where the last sweep stopped, instead
 * of starting again from the same posts and never reaching the others.
 */

import { getRedisConnection } from "@/lib/queue/client";

const KEEP_SECONDS = 7 * 24 * 60 * 60;
const FEED = "feed";

export interface PostCheck {
  at: number;
  /** How long after `at` the post is due again. */
  every: number;
}

export interface SweepSchedule {
  posts: Map<string, PostCheck>;
  /** The account's recent posts, for campaigns that match any post. */
  feed: { at: number; ids: string[] } | null;
}

const scheduleKey = (accountId: string) => `comment-sweep:${accountId}`;

export async function readSchedule(accountId: string): Promise<SweepSchedule> {
  const { [FEED]: feed, ...posts } = await getRedisConnection().hgetall(
    scheduleKey(accountId)
  );
  return {
    posts: new Map(
      Object.entries(posts).map(([id, value]) => [id, JSON.parse(value)])
    ),
    feed: feed ? JSON.parse(feed) : null,
  };
}

async function save(accountId: string, field: string, value: unknown) {
  const key = scheduleKey(accountId);
  await getRedisConnection().hset(key, field, JSON.stringify(value));
  await getRedisConnection().expire(key, KEEP_SECONDS);
}

export const savePostCheck = (
  accountId: string,
  mediaId: string,
  check: PostCheck
) => save(accountId, mediaId, check);

export const saveFeed = (accountId: string, ids: string[]) =>
  save(accountId, FEED, { at: Date.now(), ids });

/** Forgets posts no active campaign covers any more. */
export async function forgetPosts(accountId: string, mediaIds: string[]) {
  if (mediaIds.length > 0)
    await getRedisConnection().hdel(scheduleKey(accountId), ...mediaIds);
}

/** Checks every post of the account again at the next sweep. */
export async function forgetSchedule(accountId: string) {
  await getRedisConnection().del(scheduleKey(accountId));
}

/**
 * The posts to check now, most urgent first.
 *
 * Posts never checked for one of their campaigns lead, newest first. The rest
 * are ordered by how late they are for their own interval, so active posts come
 * round sooner but a waiting quiet post always overtakes them in the end.
 */
export function duePosts<T extends { mediaId: string; newestCampaign: number }>(
  posts: T[],
  checks: Map<string, PostCheck>,
  now: number
): T[] {
  return posts
    .map((post) => {
      const check = checks.get(post.mediaId);
      const lateness =
        !check || post.newestCampaign > check.at
          ? Infinity
          : (now - check.at) / check.every;
      return { post, lateness };
    })
    .filter(({ lateness }) => lateness >= 1)
    .sort((a, b) =>
      a.lateness === b.lateness
        ? b.post.newestCampaign - a.post.newestCampaign
        : b.lateness - a.lateness
    )
    .map(({ post }) => post);
}
