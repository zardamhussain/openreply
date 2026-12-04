export type PublicationPlatform = "INSTAGRAM" | "THREADS";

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

export function validatePublicationContent(
  platform: PublicationPlatform,
  caption: string,
  media: readonly { mimeType: string }[],
  provider: "META" | "ZERNIO" = "META",
) {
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
