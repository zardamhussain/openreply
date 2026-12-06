"use client";
import { useEffect, useState } from "react";

export default function AccountAvatar({
  id,
  platform,
  username,
}: {
  id: string;
  platform: string;
  username: string;
}) {
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    const controller = new AbortController();
    // YouTube channels have no profile endpoint here, so they show the initial.
    if (platform === "YOUTUBE") return;
    const path =
      platform === "INSTAGRAM"
        ? "/api/instagram/profile?instagramAccountId="
        : "/api/threads/profile?socialAccountId=";
    fetch(path + encodeURIComponent(id), { signal: controller.signal })
      .then(async (r) => {
        if (r.ok) {
          const body = await r.json();
          if (body.data?.profilePictureUrl) setSrc(body.data.profilePictureUrl);
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, [id, platform]);
  return src ? (
    <img
      src={src}
      width={28}
      height={28}
      className="inline-block rounded-full"
      alt=""
    />
  ) : (
    <span
      aria-hidden="true"
      className="inline-flex size-7 items-center justify-center rounded-full bg-surface-hover"
    >
      {username.slice(0, 1).toUpperCase()}
    </span>
  );
}
