/**
 * Proof that an account in OpenReply that came from Zernio is the one Meta
 * shared. Zernio and Meta usually give one account different IDs, and a
 * username can be renamed or taken over by someone else, so neither a
 * different ID nor an equal name says anything.
 *
 * What counts is Meta's ID of the professional account. Zernio reports it next
 * to its own. Only if it does not, the account's posts are compared: the code
 * in a post's address exists once on all of Instagram.
 */
import type { SocialAccount } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";
import { decryptToken } from "@/lib/meta/oauth";
import type { SharedInstagramAccount } from "@/lib/meta/unified";
import { listInstagramAccounts, type ZernioRemoteAccount } from "@/lib/zernio/manage-remote";
import { idAtZernio } from "./account-ids";
import { listAccountPosts } from "./account-posts";
import { createInstagramContext, type InstagramContext } from "./context";

export type SamePosts = "same" | "different" | "too few";

/** Posts that have to be found on both sides. */
const POSTS_NEEDED = 3;
const POSTS_COMPARED = 5;
/** A newer post may have reached only one side. */
const SETTLED_MS = 15 * 60_000;
const SAME_TIME_MS = 2 * 60_000;

/** The account as Zernio lists it now. Null when Zernio no longer has it. */
export async function readAtZernio(
  account: Pick<SocialAccount, "workspaceId" | "zernioAccountId" | "zernioConnectionId">
): Promise<ZernioRemoteAccount | null> {
  const connection = await prisma.zernioConnection.findFirst({
    where: { id: account.zernioConnectionId ?? "", workspaceId: account.workspaceId },
  });
  if (!connection?.profileId) return null;
  const remotes = await listInstagramAccounts({
    apiKey: decryptToken(connection.apiKey),
    profileId: connection.profileId,
  });
  return remotes.find((remote) => remote.id === account.zernioAccountId) ?? null;
}

/**
 * Meta's ID for the account, from Zernio's own answer or from an earlier one
 * that was stored. "mismatch" when the two contradict each other, for example
 * because another account was connected in Zernio in this one's place.
 */
export function professionalIdOf(
  account: Pick<SocialAccount, "platformUserId" | "instagramId" | "zernioUserId">,
  remote: ZernioRemoteAccount | null
): string | null | "mismatch" {
  if (!remote) return account.instagramId;
  if (remote.instagramId && account.instagramId)
    return remote.instagramId === account.instagramId ? remote.instagramId : "mismatch";
  if (remote.platformUserId !== idAtZernio(account)) return "mismatch";
  return remote.instagramId ?? account.instagramId;
}

/**
 * Compare the newest posts from both sides. Each has to be on the other side
 * with the same code and time, and Meta has to name this account as the one
 * that published it: a post made together with someone else is listed for both.
 */
export async function comparePosts(
  account: SocialAccount,
  shared: SharedInstagramAccount,
  meta: InstagramContext
): Promise<SamePosts> {
  const zernio = await createInstagramContext(account);
  const [atZernio, atMeta] = await Promise.all([
    listAccountPosts(zernio, { max: 25 }),
    listAccountPosts(meta, { max: 25 }),
  ]);
  const settled = Date.now() - SETTLED_MS;
  const newest = (posts: typeof atMeta) =>
    posts.filter((p) => p.shortcode && p.at < settled).sort((a, b) => b.at - a.at).slice(0, POSTS_COMPARED);
  const own = atMeta.filter((p) => p.ownerId === shared.id);
  const isIn = (posts: typeof atMeta) => (post: (typeof atMeta)[number]) =>
    posts.some((p) => p.shortcode === post.shortcode && Math.abs(p.at - post.at) <= SAME_TIME_MS);

  const fromZernio = newest(atZernio);
  const fromMeta = newest(own);
  if (Math.min(fromZernio.length, fromMeta.length) < POSTS_NEEDED) return "too few";
  return fromZernio.every(isIn(own)) && fromMeta.every(isIn(atZernio)) ? "same" : "different";
}
