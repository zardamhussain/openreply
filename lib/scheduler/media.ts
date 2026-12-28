export type PublicationPlatform = "INSTAGRAM" | "THREADS" | "YOUTUBE";
export type TrialGraduationStrategy = "MANUAL" | "SS_PERFORMANCE";

/**
 * Whether a destination can carry the platform's own AI label. Adding a platform
 * or a provider fails the typecheck until someone decides.
 */
const AI_LABEL_SUPPORT: Record<
  PublicationPlatform,
  Record<"META" | "ZERNIO", boolean>
> = {
  INSTAGRAM: { META: true, ZERNIO: true },
  THREADS: { META: true, ZERNIO: true },
  // YouTube has no direct connection.
  YOUTUBE: { META: false, ZERNIO: true },
};

export function supportsAiLabel(platform: string, provider: string): boolean {
  const providers: Record<string, boolean> | undefined =
    AI_LABEL_SUPPORT[platform as PublicationPlatform];
  return providers?.[provider] === true;
}

export const YOUTUBE_TITLE_LIMIT = 100;
export const YOUTUBE_DESCRIPTION_LIMIT = 5000;
export const INSTAGRAM_COLLABORATORS_LIMIT = 3;

const INSTAGRAM_USERNAME_PATTERN = /^[a-z0-9._]{1,30}$/;

/**
 * Normalize and validate Instagram collaborator usernames.
 * Strips leading `@`, lowercases, deduplicates, and enforces Instagram's limit of 3.
 */
export function normalizeInstagramCollaborators(
  raw: readonly string[] | null | undefined,
): string[] {
  if (!raw?.length) return [];
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const username = entry.trim().replace(/^@+/, "").toLowerCase();
    if (!username) continue;
    if (!INSTAGRAM_USERNAME_PATTERN.test(username)) {
      throw new Error(
        `Invalid Instagram collaborator username "${entry.trim()}". Use letters, numbers, periods, or underscores (max 30 chars).`,
      );
    }
    if (!seen.has(username)) {
      seen.add(username);
      unique.push(username);
    }
  }
  if (unique.length > INSTAGRAM_COLLABORATORS_LIMIT) {
    throw new Error(
      `Instagram supports up to ${INSTAGRAM_COLLABORATORS_LIMIT} collaborators per post.`,
    );
  }
  return unique;
}

export type YoutubeVisibility = "public" | "unlisted" | "private";

/** YouTube's assignable category ids. "Film" (1) is omitted: YouTube no longer assigns it. */
export const YOUTUBE_CATEGORIES = [
  { id: "2", name: "Autos & Vehicles" },
  { id: "10", name: "Music" },
  { id: "15", name: "Pets & Animals" },
  { id: "17", name: "Sports" },
  { id: "19", name: "Travel & Events" },
  { id: "20", name: "Gaming" },
  { id: "22", name: "People & Blogs" },
  { id: "23", name: "Comedy" },
  { id: "24", name: "Entertainment" },
  { id: "25", name: "News & Politics" },
  { id: "26", name: "Howto & Style" },
  { id: "27", name: "Education" },
  { id: "28", name: "Science & Technology" },
  { id: "29", name: "Nonprofits & Activism" },
] as const;

export function publicMediaUrl(raw: string): string {
  const url = URL.canParse(raw) ? new URL(raw) : null;
  const host = url?.hostname.replace(/\.$/, "") ?? "";
  // Require a domain name so local addresses, including alternate IP spellings,
  // cannot be mistaken for a public media host. Providers retrieve the asset.
  if (
    !url || url.protocol !== "https:" || url.username || url.password ||
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$/i.test(host) ||
    /(?:^|\.)(?:localhost|local|internal|lan|home|home\.arpa)$/i.test(host)
  ) {
    throw new Error("Enter a public HTTPS media URL without credentials.");
  }
  return url.href;
}

export function mediaTypeFromUrl(url: string) {
  const path = new URL(url).pathname.toLowerCase();
  if (/\.jpe?g$/.test(path)) return "image/jpeg";
  if (path.endsWith(".png")) return "image/png";
  if (path.endsWith(".mp4")) return "video/mp4";
}

export function videoThumbnailUrl(raw?: string | null): string {
  try {
    const url = publicMediaUrl(raw ?? "");
    if (mediaTypeFromUrl(url) !== "video/mp4") return url;
  } catch {
    // All invalid covers get the same field-specific error.
  }
  throw new Error("Enter a public HTTPS thumbnail image URL for each video.");
}

/** YouTube takes the title from the target, so an empty one falls back to the description's first line. */
export function youtubeTitle(
  title: string | null | undefined,
  description: string,
): string {
  const chosen = (title ?? "").trim() || (description.trim().split("\n")[0] ?? "");
  const value = [...chosen].slice(0, YOUTUBE_TITLE_LIMIT).join("").trim();
  if (!value) throw new Error("Add a YouTube video title.");
  return value;
}

export function youtubeVisibility(value: string | null | undefined): YoutubeVisibility {
  return value === "private" || value === "unlisted" ? value : "public";
}

export function validatePublicationContent(
  platform: PublicationPlatform,
  caption: string,
  media: readonly { mimeType: string }[],
  provider: "META" | "ZERNIO" = "META",
  title?: { videoTitle?: string | null; videoVisibility?: string | null; videoCategoryId?: string | null },
) {
  if (platform === "YOUTUBE") {
    if (provider !== "ZERNIO")
      throw new Error("YouTube publishes through Zernio. Connect the channel there first.");
    if (media.length !== 1 || media[0]?.mimeType !== "video/mp4")
      throw new Error("YouTube publishes exactly one MP4 video per post.");
    youtubeTitle(title?.videoTitle, caption);
    if ([...caption].length > YOUTUBE_DESCRIPTION_LIMIT)
      throw new Error("Description exceeds YouTube's 5,000 character limit.");
    return;
  }
  const ig = platform === "INSTAGRAM";
  if ([...caption].length > (ig ? 2200 : 500))
    throw new Error("Caption exceeds the platform character limit.");
  if (!media.length && (ig || !caption.trim()))
    throw new Error(
      ig ? "Instagram requires an image or video." : "Add text or media.",
    );
  const videos = media.filter((m) => m.mimeType === "video/mp4").length;
  const maxItems = !ig && provider === "ZERNIO" && videos ? 10 : 20;
  if (media.length > maxItems)
    throw new Error("This carousel supports up to " + maxItems + " items.");
  if (provider === "ZERNIO" && videos > 1)
    throw new Error("Zernio supports one video per post.");
  for (const { mimeType } of media) {
    if (
      mimeType !== "video/mp4" &&
      mimeType !== "image/jpeg" &&
      (mimeType !== "image/png" || (ig && provider === "META"))
    )
      throw new Error(
        "Choose an MP4 video, a JPEG image, or a PNG image for Threads or Zernio.",
      );
  }
}
