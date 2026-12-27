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
  PostLink,
  MediaPreview,
} from "@/components/posts/post-elements";
import PostFilters from "@/components/posts/post-filters";
import { getI18n } from "@/lib/i18n/server";

type Query = Record<string, string | undefined>;
const views = [
  "All posts",
  "Calendar",
  "Drafts",
  "Scheduled",
  "Published",
  "Failed",
] as const;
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
  const { t, label, locale } = await getI18n();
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
  // A tab sets the status itself, and the calendar sets the dates.
  const activeFilters = [
    query.platform,
    query.status !== viewStatus[view] && query.status,
    query.campaign,
    query.account,
    !calendar && filters.get("from"),
    !calendar && filters.get("to"),
  ].filter(Boolean).length;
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
    <div className="space-y-6">
      <header className="flex flex-wrap items-center gap-2">
        <nav
          aria-label={t("Posts")}
          className="flex basis-full flex-wrap gap-1 lg:mr-auto lg:basis-auto"
        >
          {views.map((v) => (
            <Link
              key={v}
              aria-current={v === view ? "page" : undefined}
              className={
                "rounded px-3 py-2 text-sm " +
                (v === view
                  ? "bg-surface-hover font-medium text-foreground"
                  : "text-muted hover:bg-surface-hover hover:text-foreground")
              }
              href={href({ view: v, status: "" })}
            >
              {t(v)}
            </Link>
          ))}
        </nav>
        {/* The key resets the fields, and closes the form, on every new view. */}
        <PostFilters
          key={params.toString()}
          activeCount={activeFilters}
          clearHref={href({
            platform: "",
            status: "",
            campaign: "",
            account: "",
            from: "",
            to: "",
          })}
        >
          <input type="hidden" name="view" value={view} />
          {["period", "date"].map(
            (k) =>
              query[k] && (
                <input key={k} type="hidden" name={k} value={query[k]} />
              ),
          )}
          {(
            [
              ["platform", t("Platform"), ["INSTAGRAM", "THREADS", "YOUTUBE"]],
              [
                "status",
                t("Publishing status"),
                Object.values(PublishingStatus),
              ],
              ["campaign", t("Campaign status"), Object.values(ActivationStatus)],
            ] as const
          ).map(([k, title, values]) => (
            <label className="text-xs text-muted" key={k}>
              {title}
              <select
                className={field + " mt-1 block w-full text-foreground"}
                name={k}
                defaultValue={
                  query[k] ?? (k === "status" ? viewStatus[view] : "") ?? ""
                }
              >
                <option value="">{t("All")}</option>
                {values.map((v) => (
                  <option key={v} value={v}>
                    {label(v)}
                  </option>
                ))}
              </select>
            </label>
          ))}
          <label className="text-xs text-muted">
            {t("Account")}
            <select
              className={field + " mt-1 block w-full text-foreground"}
              name="account"
              defaultValue={query.account ?? ""}
            >
              <option value="">{t("All")}</option>
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  @{a.username} · {label(a.platform)}
                </option>
              ))}
            </select>
          </label>
          {!calendar &&
            (
              [
                ["from", t("From")],
                ["to", t("To")],
              ] as const
            ).map(([k, title]) => (
              <label className="text-xs text-muted" key={k}>
                {title} (UTC)
                <input
                  className={field + " mt-1 block w-full text-foreground"}
                  name={k}
                  type="date"
                  defaultValue={query[k]}
                />
              </label>
            ))}
        </PostFilters>
        {edit && (
          <Link href="/posts/new" className={primary}>
            {t("Create post")}
          </Link>
        )}
      </header>
      {calendar ? (
        <section className="panel rounded p-4">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
            <Link
              className={button}
              href={href({ date: previous.toISOString().slice(0, 10) })}
            >
              {t("Previous")}
            </Link>
            <h2 className="font-semibold">
              {start.toLocaleDateString(locale, {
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
              {week ? t("Month") : t("Week")}
            </Link>
            <Link
              className={button}
              href={href({ date: end.toISOString().slice(0, 10) })}
            >
              {t("Next")}
            </Link>
          </div>
          <div className="grid grid-cols-7 overflow-x-auto text-xs">
            {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((v) => (
              <b key={v} className="p-1">
                {label(v)}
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
                        aria-label={t("Create post for {date}", { date: iso })}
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
                          p.targets.some((target) =>
                            target.publishedAt?.toISOString().startsWith(iso),
                          ),
                      )
                      .map((p) => (
                        <div key={p.id} className="my-1 break-words">
                          <PostLink id={p.id}>
                            {p.caption.slice(0, 32) || t("Media post")}
                          </PostLink>
                          {p.targets.map((target) => (
                            <p key={target.id}>
                              {label(target.platform)} ·{" "}
                              {label(publishingStatus(target, p.scheduledAt))} ·{" "}
                              {label(target.campaignStatus)}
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
              {t("No posts match this view.")}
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
                  {p.caption.slice(0, 100) || t("Media post")}
                </PostLink>
                <p className="text-sm text-muted">
                  {label(
                    getPostStatus(
                      p.targets.map((target) =>
                        publishingStatus(target, p.scheduledAt),
                      ),
                    ),
                  )}{" "}
                  ·{" "}
                  {(p.scheduledAt ?? p.createdAt).toLocaleString(locale, {
                    timeZone: p.timezone,
                  })}{" "}
                  {p.timezone}
                </p>
                {p.targets.map((target) => (
                  <p key={target.id} className="mt-1 text-sm">
                    @{target.socialAccount?.username ?? t("Disconnected")} ·{" "}
                    {label(target.platform)} ·{" "}
                    {label(publishingStatus(target, p.scheduledAt))} ·{" "}
                    {t("Campaign: {status}", {
                      status: label(target.campaignStatus),
                    })}{" "}
                    {target.postUrl && (
                      <a className="underline" href={target.postUrl}>
                        {t("View post")}
                      </a>
                    )}{" "}
                    {target.lastError ?? target.campaignError}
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
            {t("Previous results")}
          </Link>
        )}
        {data.hasMore && (
          <Link
            className={button}
            href={href({ page: String(Number(query.page ?? 1) + 1) })}
          >
            {t("More results")}
          </Link>
        )}
      </nav>
    </div>
  );
}
