// Providers can express Retry-After as either delay-seconds or an HTTP date.
export function retryAfterMs(header: string | null, now = Date.now()) {
  if (!header) return undefined;
  const delay = /^\d+$/.test(header)
    ? Number(header) * 1000
    : Date.parse(header) - now;
  return Number.isFinite(delay) && delay > 0 ? delay : undefined;
}
