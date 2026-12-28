"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState, useSyncExternalStore } from "react";
import {
  publicMediaUrl,
  mediaTypeFromUrl,
  videoThumbnailUrl,
  INSTAGRAM_COLLABORATORS_LIMIT,
  YOUTUBE_CATEGORIES,
  YOUTUBE_DESCRIPTION_LIMIT,
  YOUTUBE_TITLE_LIMIT,
  type TrialGraduationStrategy,
  type YoutubeVisibility,
} from "@/lib/scheduler/media";
import { AiLabelSwitch } from "./ai-label";
import AccountAvatar from "./account-avatar";
import { scheduledInstants } from "@/lib/posts/time";
import { CommentAutomation } from "./comment-automation";
import type { PendingCampaignInput } from "@/lib/campaigns/config";
import { button, field, primary, MediaPreview } from "./post-elements";
import { useI18n } from "@/lib/i18n/provider";

type Platform = "INSTAGRAM" | "THREADS" | "YOUTUBE";
type Account = {
  id: string;
  username: string;
  platform: Platform;
  provider: string;
  expired: boolean;
  publishingGranted: boolean | null;
};
type Asset = {
  url: string;
  mimeType: string;
  thumbnailUrl?: string | null;
};
type Target = {
  socialAccountId: string;
  caption?: string | null;
  videoTitle?: string | null;
  videoVisibility?: YoutubeVisibility | null;
  videoCategoryId?: string | null;
  videoMadeForKids?: boolean | null;
  videoSyntheticMedia?: boolean | null;
  collaborators?: string[];
  trialGraduationStrategy?: TrialGraduationStrategy | null;
  campaignConfig?: PendingCampaignInput | null;
};
type Existing = {
  id: string;
  revision: number;
  caption: string;
  aiGenerated: boolean;
  timezone: string;
  scheduledAt?: string;
  media: Asset[];
  targets: {
    socialAccountId: string;
    caption: string | null;
    videoTitle: string | null;
    videoVisibility: string | null;
    videoCategoryId: string | null;
    videoMadeForKids: boolean | null;
    videoSyntheticMedia: boolean | null;
    collaborators: string[];
    trialGraduationStrategy: string | null;
    campaignConfig: unknown;
  }[];
};
const subscribeTimezone = () => () => {};
const browserTimezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const section = "panel rounded p-5 space-y-4";
function wallTime(date: string, zone: string) {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
    .format(new Date(date))
    .replace(" ", "T");
}
export default function PostComposer({
  accounts,
  existing,
  date,
}: {
  accounts: Account[];
  existing: Existing | null;
  date?: string;
}) {
  const router = useRouter();
  const { t: translate, label: platformLabel } = useI18n();
  const [targets, setTargets] = useState<Target[]>(
    (existing?.targets as Target[]) ?? [],
  );
  const [caption, setCaption] = useState(existing?.caption ?? "");
  const [aiGenerated, setAiGenerated] = useState(existing?.aiGenerated ?? false);
  const [media, setMedia] = useState<Asset[]>(existing?.media ?? []);
  const detectedZone = useSyncExternalStore(
    subscribeTimezone,
    browserTimezone,
    () => "UTC",
  );
  const [chosenZone, setZone] = useState(existing?.timezone);
  const zone = chosenZone ?? detectedZone;
  const [local, setLocal] = useState(
    existing?.scheduledAt
      ? wallTime(existing.scheduledAt, zone)
      : date
        ? date + "T10:00"
        : "",
  );
  const [occurrence, setOccurrence] = useState(existing?.scheduledAt ?? "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState("");
  const [manualType, setManualType] = useState<string | null>(null);
  const [checkingLink, setCheckingLink] = useState(false);
  const [linkError, setLinkError] = useState("");
  const lock = useRef(false),
    key = useRef("");
  const instants = scheduledInstants(local, zone).map((d) => d.toISOString());
  const instant =
    instants.length === 1
      ? instants[0]
      : instants.find((i) => i === occurrence);
  function patch(id: string, value: Partial<Target>) {
    setTargets((all) =>
      all.map((t) => (t.socialAccountId === id ? { ...t, ...value } : t)),
    );
  }
  async function addMedia(event: React.FormEvent) {
    event.preventDefault();
    if (checkingLink || busy) return;
    setCheckingLink(true);
    try {
      const url = publicMediaUrl(link.trim());
      let mimeType: string | undefined = mediaTypeFromUrl(url) ?? (manualType || undefined);
      if (!mimeType) {
        try {
          const response = await fetch(url, { method: "HEAD", credentials: "omit", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(5000) });
          const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
          if (response.ok && type && ["image/jpeg", "image/png", "video/mp4"].includes(type)) mimeType = type;
          else if (response.ok && type && /^(image|video)\//.test(type)) {
            setLinkError("This file format is unsupported. Use JPEG, PNG or MP4.");
            return;
          }
        } catch { /* The media host may disallow browser metadata requests. */ }
      }
      if (!mimeType) {
        setManualType("");
        setLinkError("Couldn't detect the file format. Select it to add this link.");
        return;
      }
      const asset = { url, mimeType };
      setMedia((items) => [...items, asset]);
      setManualType(null);
      setLink("");
      setLinkError("");
    } catch (e) {
      setLinkError(e instanceof Error ? e.message : "Enter a public HTTPS link.");
    } finally { setCheckingLink(false); }
  }
  function move(index: number, delta: number) {
    setMedia((items) => {
      const copy = [...items];
      [copy[index], copy[index + delta]] = [copy[index + delta], copy[index]];
      return copy;
    });
  }
  async function save(intent: "draft" | "publish" | "schedule") {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    key.current ||= crypto.randomUUID();
    try {
      for (const asset of media) {
        if (asset.mimeType === "video/mp4") videoThumbnailUrl(asset.thumbnailUrl);
      }
      const res = await fetch(
        existing ? "/api/posts/" + existing.id : "/api/posts",
        {
          method: existing ? "PUT" : "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            caption,
            aiGenerated,
            targets,
            media,
            timezone: zone,
            scheduledAt: instant,
            intent,
            revision: existing?.revision,
            idempotencyKey: key.current,
          }),
        },
      );
      const result = await res.json();
      if (!res.ok) throw new Error(result.error);
      router.push("/posts/" + result.data.id);
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Unable to save.");
      lock.current = false;
      setBusy(false);
    }
  }
  return (
    <main className="max-w-5xl space-y-6">
      <Link href="/posts" className="text-sm text-muted">
        ← Posts
      </Link>
      <h1 className="text-3xl font-semibold">
        {existing ? "Edit post" : "Create post"}
      </h1>
      <section className={section}>
        <h2 className="font-semibold">Publish to</h2>
        {!accounts.length && (
          <Link className="underline" href="/settings">
            Connect a social account
          </Link>
        )}
        {accounts.map((a) => (
          <div key={a.id}>
            <label>
              <input
                type="checkbox"
                checked={targets.some((t) => t.socialAccountId === a.id)}
                onChange={(e) =>
                  setTargets((all) =>
                    e.target.checked
                      ? [
                          ...all,
                          {
                            socialAccountId: a.id,
                            ...(a.platform === "YOUTUBE"
                              ? { videoVisibility: "public" as const, videoCategoryId: "22" }
                              : {}),
                          },
                        ]
                      : all.filter((t) => t.socialAccountId !== a.id),
                  )
                }
              />{" "}
              <AccountAvatar
                id={a.id}
                platform={a.platform}
                username={a.username}
              />{" "}
              {platformLabel(a.platform)} · @{a.username} ·{" "}
              {a.expired ? "Expired" : "Connected"}
            </label>
            {a.platform === "INSTAGRAM" &&
              a.provider === "META" &&
              a.publishingGranted !== true && (
                <a
                  href="/api/instagram/connect?publishing=1"
                  className="ml-2 text-warning underline"
                >
                  Verify publishing permission · Reconnect
                </a>
              )}
            {a.expired && (
              <Link href="/settings" className="ml-2 text-warning underline">
                Token expired · Reconnect
              </Link>
            )}
          </div>
        ))}
      </section>
      <section className={section}>
        <label className="block font-semibold">
          Caption
          <textarea
            aria-label="Caption"
            className={field + " mt-2 block w-full"}
            rows={5}
            value={caption}
            onChange={(e) => setCaption(e.target.value)}
          />
        </label>
        <form onSubmit={addMedia} className="flex flex-wrap items-end gap-2">
          <label className="grow">
            Public media URL
            <input
              className={field + " mt-1 block w-full"}
              type="url"
              required
              placeholder="https://example.com/photo.jpg"
              disabled={checkingLink || busy}
              value={link}
              onChange={(e) => {
                setLink(e.target.value);
                setManualType(null);
                setLinkError("");
              }}
            />
          </label>
          {manualType !== null && <label>
            Format
            <select
              className={field + " mt-1 block"}
              value={manualType}
              onChange={(e) => setManualType(e.target.value)}
            >
              <option value="">Choose format</option>
              <option value="image/jpeg">JPEG image</option>
              <option value="image/png">PNG image</option>
              <option value="video/mp4">MP4 video</option>
            </select>
          </label>}
          <button type="submit" className={button} disabled={busy || checkingLink || manualType === "" || !link.trim()}>
            {checkingLink ? "Checking link…" : "Add media"}
          </button>
        </form>
        {linkError && <p role="alert" className="text-warning">{linkError}</p>}
        <div className="flex flex-wrap gap-4">
          {media.map((a, i) => (
            <div key={a.url + i} className="max-w-48 space-y-2">
              <MediaPreview asset={a} />
              {a.mimeType === "video/mp4" && (
                <label className="block text-sm">
                  Video thumbnail URL (required)
                  <input
                    type="url"
                    required
                    placeholder="https://example.com/cover.jpg"
                    className={field + " mt-1 block w-full"}
                    value={a.thumbnailUrl ?? ""}
                    onChange={(e) => {
                      const thumbnailUrl = e.currentTarget.value;
                      setMedia((items) => items.map((item, j) =>
                        j === i ? { ...item, thumbnailUrl } : item
                      ));
                    }}
                  />
                </label>
              )}
              <div className="flex gap-2">
                <button
                  className={button}
                  aria-label="Move earlier"
                  disabled={!i}
                  onClick={() => move(i, -1)}
                >
                  ←
                </button>
                <button
                  className={button}
                  aria-label="Move later"
                  disabled={i === media.length - 1}
                  onClick={() => move(i, 1)}
                >
                  →
                </button>
                <button
                  className={button}
                  onClick={() => setMedia((m) => m.filter((_, j) => i !== j))}
                >
                  Remove
                </button>
              </div>
            </div>
          ))}
        </div>
      </section>
      <section className={section}>
        <AiLabelSwitch
          checked={aiGenerated}
          onChange={setAiGenerated}
          accounts={accounts.filter((a) =>
            targets.some((t) => t.socialAccountId === a.id),
          )}
        />
      </section>
      {targets.map((t) => {
        const a = accounts.find((a) => a.id === t.socialAccountId);
        if (!a) return null;
        const text = t.caption ?? caption;
        const youtube = a.platform === "YOUTUBE";
        const limit = youtube
          ? YOUTUBE_DESCRIPTION_LIMIT
          : a.platform === "THREADS"
            ? 500
            : 2200;
        return (
          <section className={section} key={a.id}>
            <h2 className="font-semibold">
              {platformLabel(a.platform)} · @{a.username}
            </h2>
            {youtube && (
              <>
                <label className="block">
                  Video title
                  <input
                    aria-label="YouTube video title"
                    className={field + " mt-1 block w-full"}
                    value={t.videoTitle ?? ""}
                    maxLength={YOUTUBE_TITLE_LIMIT}
                    placeholder={text.trim().split("\n")[0] ?? ""}
                    onChange={(e) => patch(a.id, { videoTitle: e.target.value })}
                  />
                </label>
                <p className="text-xs text-muted">
                  {Array.from(t.videoTitle?.trim() || text.trim().split("\n")[0] || "")
                    .length}{" "}
                  /{YOUTUBE_TITLE_LIMIT} characters. An empty title uses the
                  first line of the description.
                </p>
                <div className="flex flex-wrap gap-4">
                  <label>
                    Visibility
                    <select
                      aria-label="Visibility"
                      className={field + " mt-1 block"}
                      value={t.videoVisibility ?? "public"}
                      onChange={(e) =>
                        patch(a.id, {
                          videoVisibility: e.target.value as YoutubeVisibility,
                        })
                      }
                    >
                      <option value="public">Public</option>
                      <option value="unlisted">Unlisted</option>
                      <option value="private">Private</option>
                    </select>
                  </label>
                  <label>
                    Category
                    <select
                      className={field + " mt-1 block"}
                      value={t.videoCategoryId ?? "22"}
                      onChange={(e) =>
                        patch(a.id, { videoCategoryId: e.target.value })
                      }
                    >
                      {YOUTUBE_CATEGORIES.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <label className="block">
                  <input
                    type="checkbox"
                    checked={t.videoMadeForKids === true}
                    onChange={(e) =>
                      patch(a.id, { videoMadeForKids: e.target.checked })
                    }
                  />{" "}
                  Made for kids
                </label>
                <p className="text-xs text-muted">
                  YouTube may block views until this is set. Marking a video for
                  kids turns off comments, notifications, personalized ads, end
                  screens and cards for it.
                </p>
                <label className="block">
                  <input
                    type="checkbox"
                    checked={aiGenerated || t.videoSyntheticMedia === true}
                    disabled={aiGenerated}
                    onChange={(e) =>
                      patch(a.id, { videoSyntheticMedia: e.target.checked })
                    }
                  />{" "}
                  Altered or synthetic content
                </label>
                <p className="text-xs text-muted">
                  {aiGenerated
                    ? translate(
                        "Already covered by the AI-generated content switch above.",
                      )
                    : "For realistic content that was altered or generated, on YouTube only. YouTube adds a disclosure label. To label every destination, use the AI-generated content switch above."}
                </p>
              </>
            )}
            {a.platform === "INSTAGRAM" && (
              <div className="space-y-2">
                <label className="block text-sm">
                  Collaborators (optional, max {INSTAGRAM_COLLABORATORS_LIMIT})
                  <input
                    className={field + " mt-1 block w-full"}
                    placeholder="e.g. partner_brand, creator_two"
                    value={(t.collaborators ?? []).join(", ")}
                    onChange={(e) =>
                      patch(a.id, {
                        collaborators: e.target.value
                          .split(",")
                          .map((entry) => entry.replace(/^@+/, "")),
                      })
                    }
                    onBlur={() =>
                      patch(a.id, {
                        collaborators: Array.from(
                          new Set(
                            (t.collaborators ?? [])
                              .map((entry) =>
                                entry.trim().replace(/^@+/, "").toLowerCase(),
                              )
                              .filter(Boolean),
                          ),
                        ).slice(0, INSTAGRAM_COLLABORATORS_LIMIT),
                      })
                    }
                  />
                </label>
                <p className="text-xs text-muted">
                  Comma-separated Instagram usernames. Each invited account must
                  accept the collab invite in Instagram for the post to appear
                  on their profile.
                </p>
                <label className="block text-sm">
                  <input
                    type="checkbox"
                    checked={t.trialGraduationStrategy != null}
                    onChange={(e) =>
                      patch(a.id, {
                        trialGraduationStrategy: e.target.checked
                          ? "SS_PERFORMANCE"
                          : null,
                      })
                    }
                  />{" "}
                  Publish as Trial Reel
                </label>
                {t.trialGraduationStrategy != null && (
                  <label className="block text-sm">
                    Graduation strategy
                    <select
                      className={field + " mt-1 block w-full"}
                      value={t.trialGraduationStrategy}
                      onChange={(e) =>
                        patch(a.id, {
                          trialGraduationStrategy: e.target
                            .value as TrialGraduationStrategy,
                        })
                      }
                    >
                      <option value="SS_PERFORMANCE">
                        Auto-graduate if it performs well
                      </option>
                      <option value="MANUAL">
                        Manual (graduate in Instagram app)
                      </option>
                    </select>
                  </label>
                )}
                <p className="text-xs text-muted">
                  Trial Reels require a single MP4 video and are shown to
                  non-followers first.
                </p>
              </div>
            )}
            <label>
              <input
                type="checkbox"
                checked={t.caption != null}
                onChange={(e) =>
                  patch(a.id, { caption: e.target.checked ? caption : null })
                }
              />{" "}
              {youtube ? "Customize description" : "Customize caption"}
            </label>
            {t.caption != null && (
              <textarea
                aria-label={
                  platformLabel(a.platform) + (youtube ? " description" : " caption")
                }
                className={field + " block w-full"}
                rows={youtube ? 8 : 3}
                value={t.caption}
                onChange={(e) => patch(a.id, { caption: e.target.value })}
              />
            )}
            <p className="text-xs text-muted">
              {Array.from(text).length} / {limit} characters
            </p>
            <details>
              <summary>Illustrative {platformLabel(a.platform)} preview</summary>
              <article className="my-3 max-w-sm space-y-2 rounded border border-border p-4">
                <strong>
                  @{a.username}
                  {a.platform === "INSTAGRAM" &&
                  (t.collaborators ?? []).some((u) => u.trim())
                    ? " and " +
                      (t.collaborators ?? [])
                        .map((u) => u.trim().replace(/^@+/, ""))
                        .filter(Boolean)
                        .map((u) => "@" + u)
                        .join(", ")
                    : ""}
                </strong>
                {youtube && media[0] && <MediaPreview asset={media[0]} />}
                {youtube && (
                  <p className="font-medium">
                    {t.videoTitle?.trim() || text.trim().split("\n")[0]}
                  </p>
                )}
                <p className="whitespace-pre-wrap">{text}</p>
                {!youtube && a.platform === "THREADS" && media[0] && (
                  <MediaPreview asset={media[0]} />
                )}
              </article>
            </details>
            {a.platform === "YOUTUBE" ? (
              <p className="text-sm text-muted">
                YouTube publishes one MP4 video per post. Comments on the video
                are not part of OpenReply, so there is no comment automation.
              </p>
            ) : (
              <>
                <h3 className="font-semibold">Comment automation</h3>
                <CommentAutomation
                  platform={a.platform}
                  value={t.campaignConfig ?? null}
                  onChange={(campaignConfig) => patch(a.id, { campaignConfig })}
                />
              </>
            )}
          </section>
        );
      })}
      <section className={section}>
        <h2 className="font-semibold">Publishing schedule</h2>
        <div className="flex flex-wrap gap-4">
          <label>
            Date and time{" "}
            <input
              className={field}
              type="datetime-local"
              value={local}
              onChange={(e) => setLocal(e.target.value)}
            />
          </label>
          <label>
            Timezone{" "}
            <select
              className={field}
              value={zone}
              onChange={(e) => setZone(e.target.value)}
            >
              {Array.from(
                new Set([zone, "UTC", ...Intl.supportedValuesOf("timeZone")]),
              ).map((z) => (
                <option key={z}>{z}</option>
              ))}
            </select>
          </label>
        </div>
        {local && !instants.length && (
          <p role="alert">
            This local time does not exist. Choose another time.
          </p>
        )}
        {instants.length > 1 && (
          <label>
            This time occurs twice.{" "}
            <select
              className={field}
              value={occurrence}
              onChange={(e) => setOccurrence(e.target.value)}
            >
              <option value="">Select an occurrence</option>
              {instants.map((i) => (
                <option key={i} value={i}>
                  {i} UTC
                </option>
              ))}
            </select>
          </label>
        )}
        {instant && (
          <p>
            {local.replace("T", " ")} · {zone} ({instant})
          </p>
        )}
        <p className="text-sm text-muted">
          {targets.length} publishing destination(s) · {media.length} media
          item(s) · {targets.filter((t) => t.campaignConfig).length} campaign(s)
          to activate
        </p>
        {error && (
          <p role="alert" className="text-warning">
            {error}
          </p>
        )}
        <div className="flex flex-wrap gap-3">
          <button
            className={button}
            disabled={busy || !!link.trim() || !targets.length}
            onClick={() => save("draft")}
          >
            Save draft
          </button>
          <button
            className={button}
            disabled={busy || !!link.trim() || !targets.length}
            onClick={() => save("publish")}
          >
            Publish now
          </button>
          <button
            className={primary}
            disabled={busy || !!link.trim() || !targets.length || !instant}
            onClick={() => save("schedule")}
          >
            Schedule post
          </button>
        </div>
      </section>
    </main>
  );
}
