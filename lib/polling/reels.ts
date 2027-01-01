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
  type InstagramMediaInsights,
} from "@/lib/meta/client";

const minute = 60000;
const later = (minutes: number) => new Date(Date.now() + minutes * minute);
const backoff = (n: number) => Math.min(1440, 2 ** Math.min(n, 11));
export function shortcode(url: string) {
  return /^https:\/\/(?:www\.)?instagram\.com\/reel\/([\w-]{1,64})\/?(?:[?#][^\s]*)?$/.exec(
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

async function readReel(code: string, old?: ReelTracker, listings?: Listings) {
  const workspaceId = process.env.REEL_WORKSPACE_ID;
  if (!workspaceId) throw Error();
  const accounts = await prisma.socialAccount.findMany({
    where: { workspaceId, platform: "INSTAGRAM", id: old?.account },
    orderBy: { id: "asc" },
  });
  let failed = false;
  for (const account of accounts) {
    if (!hasInstagramCredentials(account)) continue;
    try {
      const context = await createInstagramContext(account);
      // Share the account listing only within this sweep. A manual refresh always reads anew.
      const listing = listings?.get(account.id) ?? getAllUserMedia({ context });
      listings?.set(account.id, listing);
      const post = (await listing).find(
        (p) =>
          p.media_product_type === "REELS" &&
          shortcode(p.permalink ?? "") === code &&
          (!old || old.post === p.id),
      );
      if (!post || !/^[\w-]+$/.test(post.id)) continue;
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
        error =
          context.provider === "ZERNIO"
            ? "Check Zernio analytics access and sync"
            : e instanceof PermissionError
              ? "Reconnect Instagram with insights permission"
              : "Instagram insights unavailable";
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
        account: account.id,
        post: post.id,
        published,
        ...schedule(snapshot, published, old),
      };
    } catch {
      failed = true;
    }
  }
  if (!old) throw Error(failed ? "provider" : "missing");
  return schedule(
    {
      ...JSON.parse(old.snapshot),
      error: "Cannot access Reel. Check the connected account.",
    },
    old.published,
    old,
  );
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
    if (!bound) throw Error("missing");
    return snapshot(
      link,
      action === "refresh" ? await poll(bound.tracker) : bound.tracker,
    );
  }
  let tracker = await prisma.reelTracker.findUnique({
    where: { id: link.code },
  });
  if (
    tracker &&
    !(await prisma.socialAccount.findFirst({
      where: {
        id: tracker.account,
        workspaceId: process.env.REEL_WORKSPACE_ID,
        platform: "INSTAGRAM",
      },
    }))
  )
    throw Error("missing");
  if (!tracker) {
    const initial = await readReel(link.code);
    if (!("account" in initial)) throw Error();
    tracker = await prisma.reelTracker.upsert({
      where: { id: link.code },
      create: initial,
      update: {},
    });
  }
  await prisma.reelBinding.create({ data: link });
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
  const next = await readReel(t.id, t, listings);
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
