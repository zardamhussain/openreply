"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useI18n } from "@/lib/i18n/provider";
import { explainSwitchReason, SWITCH_REASONS } from "@/lib/instagram/switch-reasons";

type Post = { id: string; caption: string; scheduledAt: string | null };
type Preview = {
  missingSettings: string[];
  maxPosts: number;
  atZernio: Post[];
  busy: Post[];
  unsupported: Post[];
  unconfirmed: Post[];
};

function PostList({ posts }: { posts: Post[] }) {
  const { t, locale } = useI18n();
  return (
    <ul className="mt-2 space-y-1 text-sm">
      {posts.map((post) => (
        <li key={post.id} className="flex flex-wrap gap-x-2">
          <a href={`/posts/${post.id}`} className="min-w-0 truncate underline underline-offset-4">
            {post.caption || t("Untitled post")}
          </a>
          {post.scheduledAt && (
            <span className="text-muted">
              {new Date(post.scheduledAt).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

/**
 * Explains and confirms moving one Instagram account between Zernio and Meta.
 * Nothing changes until the last button is pressed.
 */
export function SwitchProvider({
  account,
  to,
  onClose,
}: {
  account: { id: string; username: string };
  to: "META" | "ZERNIO";
  onClose: () => void;
}) {
  const { t } = useI18n();
  const titleId = useId();
  const title = useRef<HTMLHeadingElement>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [movePosts, setMovePosts] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorNames, setErrorNames] = useState<string[]>([]);
  const toMeta = to === "META";

  useEffect(() => {
    title.current?.focus();
  }, []);

  useEffect(() => {
    let current = true;
    fetch(`/api/instagram/switch?${new URLSearchParams({ socialAccountId: account.id, to })}`)
      .then((response) => response.json())
      .then((payload) => {
        if (!current) return;
        if (payload.success) setPreview(payload.data);
        else setError(t("Could not check this account. Reload the page and try again."));
      })
      .catch(() => {
        if (current) setError(t("Could not check this account. Reload the page and try again."));
      });
    return () => {
      current = false;
    };
  }, [account.id, to, t]);

  async function confirmSwitch() {
    setBusy(true);
    setError(null);
    const payload = await fetch("/api/instagram/switch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ socialAccountId: account.id, to, movePosts }),
    })
      .then((response) => response.json())
      .catch(() => null);
    if (payload?.success) {
      window.location.assign(
        toMeta
          ? payload.data.authUrl
          : `/settings?${new URLSearchParams({ instagram: "switched", to: "zernio", username: payload.data.username })}`
      );
      return;
    }
    setError(
      `${t("Nothing was changed.")} ${t(explainSwitchReason(payload?.reason))}`
    );
    setErrorNames(Array.isArray(payload?.names) ? payload.names.map(String) : []);
    setBusy(false);
  }

  const tooMany = preview !== null && preview.atZernio.length > preview.maxPosts;
  const blocked =
    !preview ||
    preview.missingSettings.length > 0 ||
    preview.busy.length > 0 ||
    preview.unsupported.length > 0 ||
    tooMany;
  const needsConsent = Boolean(preview?.atZernio.length) && !movePosts;

  const points = toMeta
    ? ([
        "Campaigns, logs, clicks, follower history and links in DMs you already sent all stay.",
        "Meta’s login opens next. Choose this same account there and leave every permission on.",
        "OpenReply first checks that it is the same account. If anything is not right, nothing changes and Zernio stays in charge.",
        "The account also stays in Zernio, so you can switch back here. Keep Zernio’s own automations off.",
      ] as const)
    : ([
        "Campaigns, logs, clicks, follower history and links in DMs you already sent all stay.",
        "OpenReply first checks that Zernio still has this same account and can publish to it. If not, nothing changes.",
        "Scheduled posts are given to Zernio, which then publishes them.",
      ] as const);

  return (
    <div
      role="group"
      aria-labelledby={titleId}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !busy) onClose();
      }}
      className="space-y-4 border-t border-border pt-4 sm:basis-full"
    >
      <h3 id={titleId} ref={title} tabIndex={-1} className="text-sm font-semibold text-foreground outline-none">
        {toMeta
          ? t("Switch @{username} from Zernio to Meta", { username: account.username })
          : t("Switch @{username} back to Zernio", { username: account.username })}
      </h3>
      <ul className="list-disc space-y-1.5 pl-5 text-sm text-foreground">
        {points.map((point) => (
          <li key={point}>{t(point)}</li>
        ))}
      </ul>

      {!preview && !error && <p className="text-sm text-muted">{t("Checking scheduled posts...")}</p>}

      {preview && preview.missingSettings.length > 0 && (
        <div className="rounded border border-warning/20 bg-warning/10 p-3 text-sm text-warning">
          <p>{t("Your Meta app is not set up on this server yet. Set these and restart it, then come back:")}</p>
          <ul className="mt-2 space-y-1">
            {preview.missingSettings.map((name) => (
              <li key={name} className="font-mono text-xs">
                {name}
              </li>
            ))}
          </ul>
        </div>
      )}

      {preview && preview.busy.length > 0 && (
        <div className="rounded border border-warning/20 bg-warning/10 p-3 text-sm text-warning">
          <p>{t(SWITCH_REASONS.posts_busy)}</p>
          <PostList posts={preview.busy} />
        </div>
      )}

      {preview && preview.unsupported.length > 0 && (
        <div className="rounded border border-warning/20 bg-warning/10 p-3 text-sm text-warning">
          <p>{t(SWITCH_REASONS.posts_unsupported)}</p>
          {toMeta && <p>{t("Meta takes JPEG images, not PNG.")}</p>}
          <PostList posts={preview.unsupported} />
        </div>
      )}

      {preview && preview.atZernio.length > 0 && (
        <div className="rounded border border-border bg-surface p-3 text-sm">
          <p>
            {t(tooMany ? SWITCH_REASONS.posts_too_many : "These posts are waiting on Zernio’s schedule. OpenReply takes them off it and publishes them itself at the same time, so each goes out once:")}
          </p>
          <PostList posts={preview.atZernio} />
          {!tooMany && (
            <label className="mt-3 flex items-start gap-2">
              <input
                type="checkbox"
                checked={movePosts}
                onChange={(event) => setMovePosts(event.target.checked)}
                className="mt-0.5 h-4 w-4 accent-accent"
              />
              <span>{t("Move these posts too")}</span>
            </label>
          )}
        </div>
      )}

      {preview && preview.unconfirmed.length > 0 && (
        <div className="rounded border border-border bg-surface p-3 text-sm">
          <p>{t("It is not known whether these were published. They stay as they are and will not be published again. Check them on Instagram:")}</p>
          <PostList posts={preview.unconfirmed} />
        </div>
      )}

      {error && (
        <div role="alert" className="text-sm text-error">
          <p>{error}</p>
          {errorNames.length > 0 && (
            <ul className="mt-2 list-disc space-y-1 pl-5">
              {errorNames.map((name) => (
                <li key={name} className="break-words">
                  {name}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => void confirmSwitch()}
          disabled={busy || blocked || needsConsent}
          className="rounded bg-accent px-4 py-2 text-sm font-medium text-accent-foreground transition-colors hover:bg-accent-hover disabled:opacity-50"
        >
          {busy ? t("Switching...") : toMeta ? t("Continue to Meta") : t("Switch back to Zernio")}
        </button>
        <button
          type="button"
          onClick={onClose}
          disabled={busy}
          className="rounded border border-border px-4 py-2 text-sm font-medium text-foreground transition-colors hover:border-border-hover disabled:opacity-50"
        >
          {t("Cancel")}
        </button>
      </div>
    </div>
  );
}
