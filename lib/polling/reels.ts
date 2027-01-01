import type { ReelTracker, ReelBinding } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";
import {
  createInstagramContext,
  hasInstagramCredentials,
} from "@/lib/instagram/context";
import { getAllUserMedia } from "@/lib/instagram/read-content";
import { getMediaInsights } from "@/lib/instagram/read-analytics";
import {
  MetaApiError,
  PermissionError,
  TokenExpiredError,
  type InstagramMediaInsights,
} from "@/lib/meta/client";

const minute = 60000;
const later = (minutes: number) => new Date(Date.now() + minutes * minute);
const backoff = (n: number) => Math.min(1440, 2 ** Math.min(n, 11));
export function shortcode(url: string) {
  return /^https:\/\/(?:www\.)?instagram\.com\/(?:p|reels?)\/([\w-]{1,64})\/?(?:[?#][^\s]*)?$/.exec(
    url,
  )?.[1];
}
type Snapshot = {
  synced: number;
  error: string;
  counts: Record<string, number | null>;
};
const count = (v?: number) => (Number.isSafeInteger(v) && v! >= 0 ? v! : null);
type Listings = Map<string, ReturnType<typeof getAllUserMedia>>;

export class ReelError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
const unverified = () =>
  new ReelError(
    422,
    "Could not verify this Instagram post or Reel. Refresh the connected account’s Instagram overview and retry.",
  );
const disconnected = () =>
  new ReelError(404, "This Instagram account is not connected to OpenReply.");
const expired = () =>
  new ReelError(403, "Instagram authorization expired. Reconnect the account.");
function providerError(e: unknown) {
  if (e instanceof ReelError) return e;
  if (e instanceof TokenExpiredError) return expired();
  if (
    e instanceof PermissionError ||
    (e instanceof MetaApiError && e.code === 403)
  )
    return new ReelError(
      403,
      "Instagram permission denied. Check the connected account’s permissions.",
    );
  return new ReelError(502, "Instagram provider unavailable. Try again later.");
}

const postTypes = ["REELS", "FEED", "VIDEO", "IMAGE", "CAROUSEL_ALBUM"];
type Match = { account: string; post: string };
// The workspace bounds the lookup. Only the requested permalink can identify
// a candidate, never an account list or a caller-supplied account ID.
// Dashboard freshness only governs display. Even an older successful
// overview can locate a post because verifyPost rechecks it live on link.
async function resolveReel(code: string): Promise<Match> {
  const workspaceId = process.env.REEL_WORKSPACE_ID;
  if (!workspaceId) throw unverified();
  const permalinks = ["p", "reel", "reels"].flatMap((kind) =>
    ["www.", ""].flatMap((prefix) => {
      const base = `https://${prefix}instagram.com/${kind}/${code}`;
      return [base, base + "/"];
    }),
  );
  const matches = await prisma.$queryRaw<Match[]>`
 SELECT DISTINCT s."socialAccountId" AS account, p->>'id' AS post
 FROM "ProviderSnapshot" s
 CROSS JOIN LATERAL jsonb_array_elements(s.data->'posts') p
 WHERE s."workspaceId"=${workspaceId} AND s.kind='overview'
 AND s."fetchedAt" IS NOT NULL
 AND (s."invalidatedAt" IS NULL OR s."invalidatedAt"<s."fetchedAt")
 AND s."errorCode" IS NULL AND (p->>'mediaType') = ANY(${postTypes}::text[])
 AND split_part(split_part(p->>'permalink','?',1),'#',1)
 COLLATE "C" = ANY(${permalinks}::text[])
 LIMIT 2`;
  if (matches.length !== 1 || !matches[0].account || !matches[0].post)
    throw unverified();
  return matches[0];
}

async function connectedAccount(id: string) {
  const workspaceId = process.env.REEL_WORKSPACE_ID;
  if (!workspaceId || !id) throw unverified();
  const account = await prisma.socialAccount.findFirst({
    where: { id, workspaceId, platform: "INSTAGRAM" },
  });
  if (
    !account ||
    !hasInstagramCredentials(account) ||
    (account.provider === "ZERNIO" && !account.zernioConnectionId)
  )
    throw disconnected();
  if (
    account.provider === "META" &&
    account.tokenExpiresAt &&
    account.tokenExpiresAt.getTime() <= Date.now()
  )
    throw expired();
  return account;
}

async function verifyPost(code: string, match: Match, listings?: Listings) {
  try {
    const account = await connectedAccount(match.account);
    const context = await createInstagramContext(account);
    // Share the account listing only within this sweep. A manual refresh always reads anew.
    const listing = listings?.get(account.id) ?? getAllUserMedia({ context });
    listings?.set(account.id, listing);
    const post = (await listing).find(
      (p) =>
        postTypes.includes(p.media_product_type ?? p.media_type) &&
        shortcode(p.permalink ?? "") === code &&
        match.post === p.id,
    );
    if (!post || !/^[\w-]+$/.test(post.id)) throw unverified();
    return { context, post };
  } catch (e) {
    throw providerError(e);
  }
}

async function readReel(
  code: string,
  match: Match,
  old?: ReelTracker,
  listings?: Listings,
) {
  try {
    const { context, post } = await verifyPost(code, match, listings);
    let insights: InstagramMediaInsights = {};
    let error = "";
    const metrics = ["views", "shares", "saved", "likes", "comments"];
    const query = (metrics: string[]) =>
      getMediaInsights({ context, mediaId: post.id, metrics });
    try {
      try {
        insights = await query([...metrics, "reposts"]);
      } catch (e) {
        if (!(e instanceof MetaApiError && e.code === 100)) throw e;
        insights = await query(metrics);
      }
    } catch (e) {
      if (e instanceof TokenExpiredError) throw e;
      error =
        e instanceof PermissionError
          ? context.provider === "ZERNIO"
            ? "Check Zernio analytics access and sync"
            : "Reconnect Instagram with insights permission"
          : providerError(e).message;
    }
    const counts = {
      views: count(insights.views),
      likes: count(insights.likes ?? post.like_count),
      comments: count(insights.comments ?? post.comments_count),
      shares: count(insights.shares),
      reposts: count(insights.reposts),
      saves: count(insights.saved),
    };
    const published =
      old?.published ?? new Date(Date.parse(post.timestamp) || Date.now());
    const snapshot: Snapshot = { synced: Date.now(), counts, error };
    return {
      id: code,
      account: match.account,
      post: post.id,
      published,
      ...schedule(snapshot, published, old),
    };
  } catch (e) {
    const failure = providerError(e);
    if (!old) throw failure;
    return schedule(
      { ...JSON.parse(old.snapshot), error: failure.message },
      old.published,
      old,
    );
  }
}
function schedule(value: Snapshot, published: Date, old?: ReelTracker) {
  const age = (Date.now() - published.getTime()) / minute;
  const failures = value.error ? (old?.failures ?? 0) + 1 : 0;
  const changed =
    !old ||
    JSON.stringify(JSON.parse(old.snapshot).counts) !==
      JSON.stringify(value.counts);
  const interval = age < 1440 ? 5 : age < 10080 ? 30 : age < 43200 ? 180 : 720;
  return {
    snapshot: JSON.stringify(value),
    failures,
    due: later(
      failures
        ? backoff(failures + 3)
        : Math.min(1440, interval * (changed ? 1 : 3)),
    ),
  };
}
type Link = Pick<ReelBinding, "id" | "media" | "code">;
function snapshot(link: Link, t: ReelTracker) {
  return {
    binding: link.id,
    media: link.media,
    code: link.code,
    account: t.account,
    post: t.post,
    revision: t.revision,
    ...JSON.parse(t.snapshot),
  };
}
export async function unlink(link: Link) {
  await prisma.reelBinding.deleteMany({
    where: { id: link.id, media: link.media, code: link.code },
  });
  await prisma.reelTracker.deleteMany({
    where: { id: link.code, links: { none: {} } },
  });
}
export async function track(link: Link, action: "link" | "read" | "refresh") {
  if (action !== "link") {
    const bound = await prisma.reelBinding.findFirst({
      where: link,
      include: { tracker: true },
    });
    if (!bound) throw new ReelError(404, "Instagram link not found.");
    await connectedAccount(bound.tracker.account);
    return snapshot(
      link,
      action === "refresh" ? await poll(bound.tracker) : bound.tracker,
    );
  }
  const match = await resolveReel(link.code);
  let tracker = await prisma.reelTracker.findUnique({
    where: { id: link.code },
  });
  if (!tracker) {
    const initial = await readReel(link.code, match);
    if (!("account" in initial)) throw unverified();
    tracker = await prisma.reelTracker.upsert({
      where: { id: link.code },
      create: initial,
      update: {},
    });
  } else {
    await verifyPost(link.code, match);
  }
  if (tracker.account !== match.account || tracker.post !== match.post)
    throw unverified();
  await prisma.reelBinding.upsert({
    where: link,
    create: link,
    update: {},
  });
  return snapshot(link, tracker);
}
async function poll(t: ReelTracker, listings?: Listings) {
  const lease = later(3);
  const where = { id: t.id, revision: t.revision };
  const claim = await prisma.reelTracker.updateMany({
    where: {
      ...where,
      due: t.due,
      OR: [{ lease: null }, { lease: { lte: new Date() } }],
      links: { some: {} },
    },
    data: { lease },
  });
  if (!claim.count) throw Error();
  const next = await readReel(t.id, t, t, listings);
  return prisma.reelTracker.update({
    where: { ...where, lease },
    data: {
      lease: null,
      snapshot: next.snapshot,
      failures: next.failures,
      due: next.due,
      revision: { increment: 1 },
    },
  });
}
export async function sweepReels() {
  if (!process.env.REEL_WORKSPACE_ID) return;
  const lte = new Date();
  const due = await prisma.reelTracker.findMany({
    where: {
      due: { lte },
      OR: [{ lease: null }, { lease: { lte } }],
      links: { some: {} },
    },
    orderBy: { due: "asc" },
    take: 15,
  });
  const listings: Listings = new Map();
  for (const t of due)
    await poll(t, listings).catch(() => console.warn("Reel poll deferred"));
}
