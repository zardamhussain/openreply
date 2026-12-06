import Link from "next/link";
import { redirect } from "next/navigation";
import {
  getCurrentWorkspaceContext,
  canManageWorkspace,
} from "@/lib/workspace-access";
import { prisma } from "@/lib/db/client";
import {
  PublishingStatus,
  ActivationStatus,
} from "@/app/generated/prisma/client";
import { listPosts } from "@/lib/posts/query";
import { getPostStatus, publishingStatus } from "@/lib/posts/status";
import {
  field,
  button,
  primary,
  label,
  PostLink,
  MediaPreview,
} from "@/components/posts/post-elements";

type Query = Record<string, string | undefined>;
const views = [
  "All posts",
  "Calendar",
  "Drafts",
  "Scheduled",
  "Published",
  "Failed",
];
const viewStatus: Record<string, string> = {
  Drafts: "DRAFT",
  Scheduled: "SCHEDULED",
  Published: "PUBLISHED",
  Failed: "FAILED",
};
const dayMs = 86400000;
export default async function Posts({
  searchParams,
}: {
  searchParams: Promise<Query>;
}) {
  const context = await getCurrentWorkspaceContext();
  if (!context) redirect("/login");
  const query = await searchParams;
  const view = query.view ?? "All posts",
    calendar = view === "Calendar",
    week = query.period === "week";
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query))
    if (typeof value === "string" && value) params.set(key, value);
  function href(changes: Record<string, string>) {
    const p = new URLSearchParams(params);
    p.delete("page");
    for (const [key, value] of Object.entries(changes))
      if (value) p.set(key, value);
      else p.delete(key);
    return "/posts?" + p;
  }
  const filters = new URLSearchParams(params);
  if (viewStatus[view] && !filters.has("status"))
    filters.set("status", viewStatus[view]);
  const anchor = new Date(
    (/^\d{4}-\d\d-\d\d$/.test(query.date ?? "")
      ? query.date
      : new Date().toISOString().slice(0, 10)) + "T00:00:00Z",
  );
  if (!Number.isFinite(anchor.getTime())) redirect("/posts?view=Calendar");
  const start = new Date(anchor);
  if (week)
    start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7));
  else start.setUTCDate(1);
  const end = new Date(start);
  if (week) end.setUTCDate(end.getUTCDate() + 7);
  else end.setUTCMonth(end.getUTCMonth() + 1);
  if (calendar) {
    filters.set("from", start.toISOString());
    filters.set("to", end.toISOString());
  } else
    for (const key of ["from", "to"]) {
      const value = filters.get(key);
      if (value) {
        const date = new Date(value + "T00:00:00Z");
        if (!Number.isFinite(date.getTime())) filters.delete(key);
        else
          filters.set(
            key,
            new Date(+date + (key === "to" ? dayMs : 0)).toISOString(),
          );
      }
    }
  const [data, accounts] = await Promise.all([
    listPosts(context.workspaceId, filters),
    prisma.socialAccount.findMany({
      where: { workspaceId: context.workspaceId },
      select: { id: true, username: true, platform: true },
    }),
  ]);
  const edit = canManageWorkspace(context.role);
  const previous = new Date(start);
  if (week) previous.setUTCDate(start.getUTCDate() - 7);
  else previous.setUTCMonth(start.getUTCMonth() - 1);
  return (
    <main className="space-y-6">
      <header className="flex items-center justify-between">
        <h1 className="text-3xl font-semibold">Posts</h1>
        {edit && (
          <Link href="/posts/new" className={primary}>
            Create post
          </Link>
        )}
      </header>
      <nav className="flex flex-wrap gap-2">
        {views.map((v) => (
          <Link
            key={v}
            aria-current={v === view ? "page" : undefined}
            className={button + (v === view ? " bg-surface-hover" : "")}
            href={href({ view: v, status: "" })}
          >
            {v}
          </Link>
        ))}
      </nav>
      <form className="flex flex-wrap items-end gap-2">
        <input type="hidden" name="view" value={view} />
        {["period", "date"].map((k) => (
          <input key={k} type="hidden" name={k} value={query[k] ?? ""} />
        ))}
        {[
          ["platform", "Platform", ["INSTAGRAM", "THREADS", "YOUTUBE"]],
          ["status", "Publishing status", Object.values(PublishingStatus)],
          ["campaign", "Campaign status", Object.values(ActivationStatus)],
        ].map(([k, title, values]) => (
          <label className="text-xs" key={String(k)}>
            {title}
            <select
              className={field + " block"}
              name={String(k)}
              defaultValue={
                query[String(k)] ??
                (k === "status" ? viewStatus[view] : "") ??
                ""
              }
            >
              <option value="">All</option>
              {(values as string[]).map((v) => (
                <option key={v} value={v}>
                  {label(v)}
                </option>
              ))}
            </select>
          </label>
        ))}
        <label className="text-xs">
          Account
          <select
            className={field + " block"}
            name="account"
            defaultValue={query.account ?? ""}
          >
            <option value="">All</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                @{a.username} · {label(a.platform)}
              </option>
            ))}
          </select>
        </label>
        {!calendar &&
          ["from", "to"].map((k) => (
            <label className="text-xs" key={k}>
              {label(k)} (UTC)
              <input
                className={field + " block"}
                name={k}
                type="date"
                defaultValue={query[k]}
              />
            </label>
          ))}
        <button className={button}>Apply filters</button>
      </form>
      {calendar ? (
        <section className="panel rounded p-4">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
            <Link
              className={button}
              href={href({ date: previous.toISOString().slice(0, 10) })}
            >
              Previous
            </Link>
            <h2 className="font-semibold">
              {start.toLocaleDateString("en", {
                month: "long",
                year: "numeric",
                ...(week ? { day: "numeric" } : {}),
                timeZone: "UTC",
              })}{" "}
              · UTC
            </h2>
            <Link
              className={button}
              href={href({ period: week ? "month" : "week" })}
            >
              {week ? "Month" : "Week"}
            </Link>
            <Link
              className={button}
              href={href({ date: end.toISOString().slice(0, 10) })}
            >
              Next
            </Link>
          </div>
          <div className="grid grid-cols-7 overflow-x-auto text-xs">
            {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((v) => (
              <b key={v} className="p-1">
                {v}
              </b>
            ))}
            {Array.from({ length: (start.getUTCDay() + 6) % 7 }, (_, i) => (
              <div key={"blank" + i} />
            ))}
            {Array.from(
              { length: Math.round((+end - +start) / dayMs) },
              (_, i) => {
                const day = new Date(+start + i * dayMs),
                  iso = day.toISOString().slice(0, 10);
                return (
                  <div key={iso} className="min-h-20 border border-border p-1">
                    {edit ? (
                      <Link
                        aria-label={"Create post for " + iso}
                        href={"/posts/new?date=" + iso}
                      >
                        {day.getUTCDate()} +
                      </Link>
                    ) : (
                      day.getUTCDate()
                    )}
                    {data.posts
                      .filter(
                        (p) =>
                          p.scheduledAt?.toISOString().startsWith(iso) ||
                          p.targets.some((t) =>
                            t.publishedAt?.toISOString().startsWith(iso),
                          ),
                      )
                      .map((p) => (
                        <div key={p.id} className="my-1 break-words">
                          <PostLink id={p.id}>
                            {p.caption.slice(0, 32) || "Media post"}
                          </PostLink>
                          {p.targets.map((t) => (
                            <p key={t.id}>
                              {label(t.platform)} ·{" "}
                              {label(publishingStatus(t, p.scheduledAt))} ·{" "}
                              {label(t.campaignStatus)}
                            </p>
                          ))}
                        </div>
                      ))}
                  </div>
                );
              },
            )}
          </div>
        </section>
      ) : (
        <div className="space-y-3">
          {!data.posts.length && (
            <p className="panel rounded p-8 text-center">
              No posts match this view.
            </p>
          )}
          {data.posts.map((p) => (
            <article
              className="panel flex flex-wrap items-start gap-4 rounded p-4"
              key={p.id}
            >
              {p.media[0] && (
                <div className="w-20">
                  <MediaPreview asset={p.media[0]} />
                </div>
              )}
              <div className="min-w-0 flex-1">
                <PostLink id={p.id}>
                  {p.caption.slice(0, 100) || "Media post"}
                </PostLink>
                <p className="text-sm text-muted">
                  {label(
                    getPostStatus(
                      p.targets.map((t) => publishingStatus(t, p.scheduledAt)),
                    ),
                  )}{" "}
                  ·{" "}
                  {(p.scheduledAt ?? p.createdAt).toLocaleString("en", {
                    timeZone: p.timezone,
                  })}{" "}
                  {p.timezone}
                </p>
                {p.targets.map((t) => (
                  <p key={t.id} className="mt-1 text-sm">
                    @{t.socialAccount?.username ?? "Disconnected"} ·{" "}
                    {label(t.platform)} ·{" "}
                    {label(publishingStatus(t, p.scheduledAt))} · Campaign{" "}
                    {label(t.campaignStatus)}{" "}
                    {t.postUrl && (
                      <a className="underline" href={t.postUrl}>
                        View post
                      </a>
                    )}{" "}
                    {t.lastError ?? t.campaignError}
                  </p>
                ))}
              </div>
            </article>
          ))}
        </div>
      )}
      <nav className="flex gap-3">
        {Number(query.page) > 1 && (
          <Link
            className={button}
            href={href({ page: String(Number(query.page) - 1) })}
          >
            Previous results
          </Link>
        )}
        {data.hasMore && (
          <Link
            className={button}
            href={href({ page: String(Number(query.page ?? 1) + 1) })}
          >
            More results
          </Link>
        )}
      </nav>
    </main>
  );
}
