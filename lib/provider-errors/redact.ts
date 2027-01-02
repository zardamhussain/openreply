/**
 * Makes a provider's error text safe to store, log and show. Zernio's v1 API
 * passes Meta's errors through unfiltered, so the text can hold anything.
 */

const MAX_MESSAGE = 200;
// Bounds the work on a huge message, well above what is kept.
const MAX_INPUT = 4_000;

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const SECRET_PREFIX = /\b(?:EAA|IGQ|IGA|THQ|THA|eyJ|sk_|pk_|zrk_|zk_|re_)[\w\-.|]{6,}/g;

/** `hide` holds values known to be private here: keys, message text, names. */
export function safeMessage(
  text: unknown,
  hide: (string | null | undefined)[] = []
): string | undefined {
  if (typeof text !== "string") return undefined;
  let safe = text.slice(0, MAX_INPUT);
  // A secret cut in half would no longer look like one.
  if (text.length > MAX_INPUT) safe = safe.replace(/\S*$/, "");
  for (const value of hide) {
    const wanted = value?.trim();
    if (!wanted || wanted.length < 2) continue;
    safe = safe.replace(
      new RegExp(`(?<![\\p{L}\\p{N}_])${escape(wanted)}(?![\\p{L}\\p{N}_])`, "giu"),
      "[hidden]"
    );
  }
  safe = safe
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/<[^<>]{0,500}>/g, " ")
    .replace(/\b[a-z][a-z0-9+.-]{1,20}:\/\/\S+/gi, "[link]")
    .replace(/[^\s@<>"'(]{1,64}@[^\s@<>"')]{1,190}\.[a-z]{2,}/gi, "[email]")
    .replace(/\b(bearer|basic)\s+[^\s"',;]+/gi, "$1 [hidden]")
    .replace(
      /([\w-]{0,40}(?:token|secret|password|passwd|api[_-]?key|signature|authorization|cookie|session)["']?\s{0,3}[:=]\s{0,3}["']?)(?!\[hidden\])[^\s"',;&]+/gi,
      "$1[hidden]"
    )
    .replace(SECRET_PREFIX, "[hidden]")
    .replace(/\b\d{12,}\b/g, "[id]")
    // Anything long and random-looking. Names such as
    // instagram_business_manage_messages are kept.
    .replace(/[\w\-+/=|.~%]{24,}/g, (run) =>
      /^[a-z]{1,20}(?:[_./-][a-z]{1,20})+\.?$/.test(run) ? run : "[hidden]"
    )
    .replace(/\+\d[\d\s().-]{7,20}\d/g, "[phone]")
    .replace(/(^|[^\w])@[\w.]{2,}/g, "$1@[name]")
    // Meta: "You can't send media to <name> unless they follow you."
    .replace(/\bto .{1,80}? (unless (?:they|he|she)\b)/gi, "to this person $1")
    .replace(/\s+/g, " ")
    .trim();
  if (!safe) return undefined;
  return safe.length > MAX_MESSAGE ? `${safe.slice(0, MAX_MESSAGE - 1)}…` : safe;
}

/** A short machine-readable word such as `platform_api_error`, or nothing. */
export function safeCode(value: unknown): string | undefined {
  return typeof value === "string" &&
    /^[A-Za-z][A-Za-z0-9_.-]{0,47}$/.test(value) &&
    value.search(SECRET_PREFIX) === -1
    ? value
    : undefined;
}

/** Meta's fbtrace_id or a request ID. It looks random, so only its shape is checked. */
export function safeTraceId(
  value: unknown,
  hide: (string | null | undefined)[] = []
): string | undefined {
  return typeof value === "string" &&
    /^[A-Za-z0-9_-]{6,48}$/.test(value) &&
    value.search(SECRET_PREFIX) === -1 &&
    !hide.some((secret) => secret && (secret.includes(value) || value.includes(secret)))
    ? value
    : undefined;
}

export function safeInteger(value: unknown): number | undefined {
  const number =
    typeof value === "string" && /^-?\d{1,10}$/.test(value) ? Number(value) : value;
  return typeof number === "number" &&
    Number.isInteger(number) &&
    Math.abs(number) < 1e10
    ? number
    : undefined;
}
