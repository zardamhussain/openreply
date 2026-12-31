/**
 * Whether campaigns go on working through the other connection, and whether
 * comments that were answered are recognised there. Meta does not say that its
 * two logins number posts and comments alike, nor does Zernio, so it is looked
 * up each time. Nothing is changed here.
 */
import { prisma } from "@/lib/db/client";
import { getCommentIdentity, type InstagramComment } from "@/lib/meta/client";
import { isUnknown, knowsPost, listAccountPosts, shortcodeOf, type AccountPost } from "./account-posts";
import type { InstagramContext } from "./context";
import { getRecentMediaComments } from "./read-content";
import { SwitchError } from "./switch-error";

type Sides = {
  accountId: string;
  /** Meta's ID of the account. */
  instagramId: string;
  /** The connection still in charge. Null when it cannot be used any more. */
  from: InstagramContext | null;
  to: InstagramContext;
};

const MAX_LISTED = 500;

async function inGroups<T, R>(items: T[], size: number, run: (item: T) => Promise<R>) {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += size)
    results.push(...(await Promise.all(items.slice(i, i + size).map(run))));
  return results;
}

const listOrNone = (context: InstagramContext, done?: (posts: AccountPost[]) => boolean) =>
  listAccountPosts(context, { max: MAX_LISTED, done }).catch((error: unknown) => {
    if (isUnknown(error)) return [];
    throw error;
  });

/** The posts that campaigns answer on now, or will once they start. */
export async function watchedPosts(accountId: string, db: Pick<typeof prisma, "automation" | "scheduledPostTarget"> = prisma) {
  const [campaigns, targets] = await Promise.all([
    db.automation.findMany({
      where: { socialAccountId: accountId, postId: { not: null } },
      orderBy: { createdAt: "desc" },
      select: { postId: true, postUrl: true, name: true, isActive: true },
    }),
    db.scheduledPostTarget.findMany({
      where: {
        socialAccountId: accountId,
        nativePostId: { not: null },
        campaignStatus: { in: ["PENDING", "ACTIVATING", "RETRY_PENDING"] },
      },
      select: { nativePostId: true, postUrl: true, campaignConfig: true },
    }),
  ]);
  const posts = new Map<string, { shortcode: string | null; names: string[] }>();
  const add = (id: string, url: string | null, name: string | null) => {
    const post = posts.get(id) ?? { shortcode: null, names: [] };
    post.shortcode ??= shortcodeOf(url);
    if (name) post.names.push(name);
    posts.set(id, post);
  };
  // A paused campaign answers nothing, so it cannot stop the switch by itself.
  for (const c of campaigns) add(c.postId!, c.postUrl, c.isActive ? c.name : null);
  for (const t of targets)
    add(t.nativePostId!, t.postUrl, String((t.campaignConfig as { name?: unknown } | null)?.name ?? "") || null);
  return posts;
}

/**
 * The new ID of every watched post that has another one on the new side. A post
 * is matched by its ID, or else by the code in its address. If a campaign's
 * post cannot be found there, the switch stops, unless the post is gone from
 * the old side too.
 */
export async function findPosts({ accountId, instagramId, from, to }: Sides) {
  const watched = await watchedPosts(accountId);
  const moved = new Map<string, string>();
  if (!watched.size) return { checked: new Set<string>(), moved };

  const ids = [...watched.keys()];
  const listed = await listOrNone(to, (posts) => {
    const found = new Set(posts.map((p) => p.id));
    return ids.every((id) => found.has(id));
  });
  const listedIds = new Set(listed.map((p) => p.id));
  const rest = ids.filter((id) => !listedIds.has(id));

  const lost: string[] = [];
  if (rest.length) {
    // Null: the old side does not answer, so nobody can say whether a post is gone.
    const old = from ? await listOrNone(from).catch(() => null) : null;
    const byCode = new Map(listed.flatMap((p) => (p.shortcode ? [[p.shortcode, p.id] as const] : [])));
    await inGroups(rest, 5, async (id) => {
      const { shortcode, names } = watched.get(id)!;
      const before = old?.find((p) => p.id === id);
      const code = before?.shortcode ?? shortcode;
      const match = code && byCode.get(code);
      if (match) {
        moved.set(id, match);
        return;
      }
      // Not among the newest posts, but known by its ID.
      if (await knowsPost(to, id, instagramId)) return;
      const gone =
        old !== null && !before && !(await knowsPost(from!, id, instagramId).catch(() => true));
      if (!gone) lost.push(...names);
    });
  }
  if (lost.length) throw new SwitchError("campaign_posts", [...new Set(lost)].slice(0, 20));
  return { checked: new Set(ids), moved };
}

/** As far back as the comment sweep looks, so as far as an answer could be repeated. */
const HANDLED_SINCE_MS = Math.max(72, Number(process.env.COMMENT_POLL_LOOKBACK_HOURS ?? 72)) * 3_600_000;
/** Zernio may list comments from a copy that is this old. */
const ZERNIO_CACHE_MS = 12 * 60_000;
const COMMENTS_ASKED = 10;
const POSTS_READ = 20;
const FEED_READ = 10;

async function readComments(context: InstagramContext, postIds: string[], since: number) {
  const pages = await inGroups(postIds, 5, (mediaId) =>
    getRecentMediaComments({ context, mediaId, sinceMs: since, max: 100 }).catch((error: unknown) => {
      if (isUnknown(error)) return [] as InstagramComment[];
      throw error;
    })
  );
  return pages.flat();
}

/**
 * The number of a comment is what stops a second answer, so the new side has to
 * use the same ones. "same" once it knows one that was handled; "none" when
 * there is nothing left that could be answered again.
 */
export async function checkCommentNumbers({ accountId, from, to }: Sides, moved: Map<string, string>) {
  const since = Date.now() - HANDLED_SINCE_MS;
  const handled = await prisma.deliveryLog.findMany({
    where: {
      socialAccountId: accountId,
      createdAt: { gte: new Date(since) },
      // These two are about messages and button taps.
      NOT: [{ commentId: { startsWith: "dm:" } }, { commentId: { startsWith: "reveal:" } }],
    },
    select: { commentId: true, commentText: true, commenterName: true, createdAt: true },
    orderBy: { createdAt: "desc" },
    take: 1000,
  });
  if (!handled.length) return "none" as const;
  const handledAt = new Map(handled.map((log) => [log.commentId, log.createdAt.getTime()]));

  if (to.provider === "META") {
    const { accessToken } = to;
    const known = await inGroups([...handledAt.keys()].slice(0, COMMENTS_ASKED), 5, (id) =>
      getCommentIdentity(accessToken, id).then(
        (comment) => comment.id === id,
        (error: unknown) => {
          if (isUnknown(error)) return false;
          throw error;
        }
      )
    );
    if (known.includes(true)) return "same" as const;
  }

  // Otherwise look at the comments on the posts themselves.
  const campaigns = await prisma.automation.findMany({
    where: { socialAccountId: accountId, isActive: true },
    orderBy: { createdAt: "desc" },
    select: { postId: true, matchAnyPost: true },
  });
  const newId = (id: string) => moved.get(id) ?? id;
  const own = [...new Set(campaigns.flatMap((c) => (c.postId ? [c.postId] : [])))];
  const anyPost = campaigns.some((c) => !c.postId && c.matchAnyPost);
  const feed = async (side: InstagramContext) =>
    anyPost
      ? (await listAccountPosts(side, { max: FEED_READ })).slice(0, FEED_READ).map((p) => p.id)
      : [];
  const read = own.slice(0, POSTS_READ);

  const now = await readComments(to, [...new Set([...read.map(newId), ...(await feed(to))])], since);
  if (now.some((c) => handledAt.has(c.id))) return "same" as const;
  const key = (name: string | null | undefined, text: string) => `${name?.toLowerCase()}\n${text.trim()}`;
  const answered = new Set(
    handled.filter((log) => log.commenterName).map((log) => key(log.commenterName, log.commentText))
  );
  // The same person's same words under a number OpenReply has never seen.
  if (now.some((c) => c.from?.username && answered.has(key(c.from.username, c.text ?? ""))))
    throw new SwitchError("comment_ids");

  // Neither found nor contradicted: they were deleted, or are numbered anew.
  const before = from
    ? await feed(from)
        .then((ids) => readComments(from, [...new Set([...read, ...ids])], since))
        .catch(() => null)
    : null;
  if (!before) throw new SwitchError("comments_unclear");
  const stillThere = before.filter((c) => handledAt.has(c.id));
  const settled = Date.now() - ZERNIO_CACHE_MS;
  if (stillThere.some((c) => to.provider === "META" || handledAt.get(c.id)! < settled))
    throw new SwitchError("comment_ids");
  if (stillThere.length || own.length > POSTS_READ) throw new SwitchError("comments_unclear");
  return "none" as const;
}
