/** What identifies an account's posts, read the same way from Zernio and Meta. */
import {
  getMediaIdentities,
  getMediaIdentity,
  MetaApiError,
  RateLimitError,
  TokenExpiredError,
  type MediaIdentity,
} from "@/lib/meta/client";
import { zernioRequest } from "@/lib/zernio/client";
import type { InstagramContext } from "./context";
import { getRecentMediaComments } from "./read-content";

export type AccountPost = {
  id: string;
  /** The code in the post's address. Every post on Instagram has its own. */
  shortcode: string | null;
  /** When it was published, in milliseconds. */
  at: number;
  /** Meta only: who published it. */
  ownerId?: string;
};

export function shortcodeOf(url: string | null | undefined) {
  return (
    /^https?:\/\/(?:www\.)?instagram\.com\/(?:[^/?#]+\/)?(?:p|reels?|tv)\/([\w-]+)/.exec(url ?? "")?.[1] ?? null
  );
}

/** The connection answered, and does not know or show what was asked for. */
export function isUnknown(error: unknown) {
  return (
    error instanceof MetaApiError &&
    !(error instanceof RateLimitError) &&
    !(error instanceof TokenExpiredError) &&
    // Meta's 1 and 2 are its own failures. Zernio's codes are HTTP statuses.
    error.code !== 1 &&
    error.code !== 2 &&
    error.code < 500
  );
}

const fromMeta = (media: MediaIdentity): AccountPost => ({
  id: media.id,
  shortcode: shortcodeOf(media.permalink),
  at: Date.parse(media.timestamp ?? ""),
  ownerId: media.owner?.id,
});

/** The newest posts, until `done` says that is enough or `max` are read. */
export async function listAccountPosts(
  context: InstagramContext,
  { max, done = () => false }: { max: number; done?: (posts: AccountPost[]) => boolean }
): Promise<AccountPost[]> {
  const posts: AccountPost[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    if (cursor) seen.add(cursor);
    if (context.provider === "META") {
      const page = await getMediaIdentities(context.accessToken, cursor);
      posts.push(...page.media.map(fromMeta));
      cursor = page.after;
    } else {
      const query = new URLSearchParams({ limit: "100", ...(cursor ? { cursor } : {}) });
      const page = await zernioRequest<{
        posts?: { id: string; permalink?: string; createdTime?: string }[];
        pagination?: { nextCursor?: string | null };
      }>({
        apiKey: context.apiKey,
        path: `/accounts/${encodeURIComponent(context.accountId)}/posts?${query}`,
      });
      for (const post of page.posts ?? [])
        posts.push({ id: post.id, shortcode: shortcodeOf(post.permalink), at: Date.parse(post.createdTime ?? "") });
      cursor = page.pagination?.nextCursor ?? undefined;
    }
  } while (cursor && !seen.has(cursor) && posts.length < max && !done(posts));
  return posts;
}

/** Whether this connection can work with the post. For Meta it must also be the account's own. */
export async function knowsPost(context: InstagramContext, postId: string, instagramId: string) {
  try {
    if (context.provider === "ZERNIO") {
      await getRecentMediaComments({ context, mediaId: postId, sinceMs: Date.now(), max: 1 });
      return true;
    }
    const { owner } = await getMediaIdentity(context.accessToken, postId);
    return !owner || owner.id === instagramId;
  } catch (error) {
    if (isUnknown(error)) return false;
    throw error;
  }
}
