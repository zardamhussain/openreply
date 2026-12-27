import { publicMediaUrl, videoThumbnailUrl } from "@/lib/scheduler/media";
import Link from "next/link";
export const field =
  "rounded border border-border bg-surface px-3 py-2 text-sm";
export const button =
  "inline-flex items-center justify-center rounded border border-border px-3 py-2 text-sm hover:bg-surface-hover disabled:opacity-50";
export const primary =
  "inline-flex items-center justify-center rounded bg-accent px-4 py-2 text-sm font-semibold text-accent-foreground disabled:opacity-50";
export function label(value: string) {
  const words = value.toLowerCase().replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}
export function MediaPreview({
  asset,
}: {
  asset: { url: string; mimeType: string; thumbnailUrl?: string | null };
}) {
  let src: string;
  try {
    src = publicMediaUrl(asset.url);
  } catch {
    return (
      <p className="text-sm text-warning">
        Replace this media item with a public HTTPS link.
      </p>
    );
  }
  let poster: string | undefined;
  if (asset.thumbnailUrl) {
    try { poster = videoThumbnailUrl(asset.thumbnailUrl); } catch { /* Partial URL while editing. */ }
  }
  return asset.mimeType.startsWith("video/") ? (
    <video poster={poster} controls preload="metadata" className="max-h-52 rounded" src={src} />
  ) : (
    <img
      alt="Post media"
      className="max-h-52 max-w-full rounded object-contain"
      src={src}
    />
  );
}
export function PostLink({
  id,
  children,
}: {
  id: string;
  children: React.ReactNode;
}) {
  return (
    <Link
      href={"/posts/" + id}
      className="font-medium underline decoration-border underline-offset-4"
    >
      {children}
    </Link>
  );
}
