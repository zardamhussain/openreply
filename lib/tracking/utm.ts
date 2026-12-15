export const UTM_MEDIUM = "open_reply";

export const SUPPORTED_UTM_PLATFORMS = [
  "instagram",
  "threads",
  "youtube",
] as const;

export type UtmPlatform = (typeof SUPPORTED_UTM_PLATFORMS)[number];

export interface UtmLinkOptions {
  platform?: string | null;
  account?: string | null;
  utmCampaign?: string | null;
  utmContent?: string | null;
}

/**
 * Enforce UTM guidelines: lowercase and replace all spaces with underscores.
 */
export function normalizeUtmValue(
  value: string | null | undefined
): string | null {
  if (value == null) return null;
  const normalized = value.trim().toLowerCase().replace(/\s+/g, "_");
  return normalized.length > 0 ? normalized : null;
}

export function normalizeUtmPlatform(
  platform: string | null | undefined
): UtmPlatform | null {
  const normalized = normalizeUtmValue(platform);
  if (!normalized) return null;
  return SUPPORTED_UTM_PLATFORMS.includes(normalized as UtmPlatform)
    ? (normalized as UtmPlatform)
    : null;
}

export function normalizeUtmAccount(
  account: string | null | undefined
): string | null {
  if (account == null) return null;
  return normalizeUtmValue(account.trim().replace(/^@+/, ""));
}

export function buildUtmSource(
  platform: string | null | undefined,
  account: string | null | undefined
): string | null {
  const normalizedPlatform = normalizeUtmPlatform(platform);
  const normalizedAccount = normalizeUtmAccount(account);
  if (!normalizedPlatform || !normalizedAccount) return null;
  return `${normalizedPlatform}_${normalizedAccount}`;
}

export function isPlayStoreUrl(url: URL): boolean {
  return (
    url.hostname.toLowerCase() === "play.google.com" &&
    url.pathname.startsWith("/store/apps")
  );
}

/**
 * Append OpenReply UTM parameters to a destination URL.
 *
 * Standard web links receive normal query parameters. Google Play Store links
 * receive a single URL-encoded `referrer` parameter so the Play Install
 * Referrer API preserves all UTM tags.
 */
export function appendUtmParams(
  destinationUrl: string,
  options: UtmLinkOptions
): string {
  let url: URL;
  try {
    url = new URL(destinationUrl);
  } catch {
    return destinationUrl;
  }

  const utmSource = buildUtmSource(options.platform, options.account);
  const utmCampaign = normalizeUtmValue(options.utmCampaign);
  const utmContent = normalizeUtmValue(options.utmContent);

  const params: [string, string][] = [];
  if (utmSource) {
    params.push(["utm_source", utmSource]);
  }
  if (utmSource || utmCampaign || utmContent) {
    params.push(["utm_medium", UTM_MEDIUM]);
  }
  if (utmCampaign) {
    params.push(["utm_campaign", utmCampaign]);
  }
  if (utmContent) {
    params.push(["utm_content", utmContent]);
  }

  if (params.length === 0) return destinationUrl;

  if (isPlayStoreUrl(url)) {
    const referrerParams = new URLSearchParams(
      url.searchParams.get("referrer") ?? ""
    );
    for (const [key, value] of params) {
      referrerParams.set(key, value);
    }
    url.searchParams.set("referrer", referrerParams.toString());
    return url.toString();
  }

  for (const [key, value] of params) {
    url.searchParams.set(key, value);
  }
  return url.toString();
}
