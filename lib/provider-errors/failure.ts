/**
 * Why Zernio or Meta refused a request: the few fields that are kept from the
 * answer, and what they mean. Safe to import in the browser.
 */
import { safeCode, safeInteger, safeMessage, safeTraceId } from "./redact";

export type FailureReason =
  | "CANNOT_MESSAGE"
  | "PRIVATE_REPLY_USED"
  | "RATE_LIMITED"
  | "LOGIN_EXPIRED"
  | "TEMPORARY"
  | "UNKNOWN";

/** Everything that is kept. Nothing else from the answer may be added unread. */
export interface ProviderFailure {
  source: "ZERNIO" | "META";
  /** HTTP status; absent when no answer arrived. */
  status?: number;
  /** Zernio's own code and type. */
  code?: string;
  type?: string;
  platformCode?: number;
  platformSubcode?: number;
  message?: string;
  /** The comment's only private reply is spent. */
  privateReplyConsumed?: boolean;
  retryAfterMs?: number;
  traceId?: string;
}

/** What DeliveryLog.failure holds. */
export interface StoredFailure extends ProviderFailure {
  /** The newest attempt, when this answer is kept as the cause. */
  latest?: ProviderFailure & { attempt: number };
}

/**
 * Refusals that follow from Instagram's rules about a person or a comment. They
 * are normal at volume and are not a fault of the system.
 */
export const EXPECTED_REASONS: FailureReason[] = [
  "CANNOT_MESSAGE",
  "PRIVATE_REPLY_USED",
];

/** A button, card or attachment sent to someone who does not follow the account. */
export const NOT_A_FOLLOWER = 1545133;
/** Meta refuses a DM this long after the person last wrote. */
export const WINDOW_CLOSED = [2534022, 2018278];
const ALREADY_REPLIED = 2534023;
const PRIVATE_REPLY_SPENT_CODE = 10900;

const CANNOT_MESSAGE_SUBCODES = [
  NOT_A_FOLLOWER,
  2534014, // commenter not found
  2534024, // comment older than 7 days
  2534025, // not eligible for a private reply
  ...WINDOW_CLOSED,
];
const RATE_LIMIT_CODES = [4, 17, 32, 368, 613, 80002, 80006];
const LOGIN_CODES = [
  "invalid_credentials",
  "reconnect_required",
  "account_disconnected",
];

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Fields)
    : {};

function withoutEmpty(failure: ProviderFailure): ProviderFailure {
  return Object.fromEntries(
    Object.entries(failure).filter(([, value]) => value !== undefined)
  ) as unknown as ProviderFailure;
}

export function readZernioFailure({
  status,
  body,
  retryAfterMs,
  hide,
}: {
  status?: number;
  body?: unknown;
  retryAfterMs?: number;
  hide?: (string | null | undefined)[];
}): ProviderFailure {
  // v1 answers flat, with the text in `error`. v2 nests all of it in `error`.
  const flat = fields(body);
  const nested = typeof flat.error === "object";
  const root = nested ? fields(flat.error) : flat;
  const details = fields(root.details);
  const platform = fields(root.platformError ?? details.platformError);
  const text = nested ? root.message : root.error;
  // Meta's text for the person often names them. Zernio may repeat it.
  const forPerson = [platform.error_user_msg, platform.error_user_title].filter(
    (value): value is string => typeof value === "string" && value.length > 0
  );
  const repeatsIt =
    typeof text === "string" && forPerson.some((value) => text.includes(value));
  const consumed = details.privateReplyConsumed ?? root.privateReplyConsumed;
  return withoutEmpty({
    source: "ZERNIO",
    status,
    code: safeCode(root.code),
    type: safeCode(root.type),
    platformCode: safeInteger(platform.code),
    platformSubcode: safeInteger(platform.error_subcode ?? platform.subcode),
    message: safeMessage(
      text && !repeatsIt ? text : platform.message,
      [...(hide ?? []), ...forPerson]
    ),
    privateReplyConsumed: typeof consumed === "boolean" ? consumed : undefined,
    retryAfterMs,
    traceId: safeTraceId(
      platform.fbtrace_id ?? platform.fbtraceId ?? root.requestId,
      hide
    ),
  });
}

/** `error` is the error object of a Graph API answer, if there was one. */
export function readMetaFailure({
  status,
  error,
  retryAfterMs,
}: {
  status?: number;
  error?: unknown;
  retryAfterMs?: number;
}): ProviderFailure {
  const root = fields(error);
  return withoutEmpty({
    source: "META",
    status,
    type: safeCode(root.type),
    platformCode: safeInteger(root.code),
    platformSubcode: safeInteger(root.error_subcode),
    message: safeMessage(root.message),
    retryAfterMs,
    traceId: safeTraceId(root.fbtrace_id),
  });
}

/**
 * Whether the answer says that the comment's one private reply is spent. This
 * only names the reason. It must not stop retries: first DMs refused with a 400
 * have gone out on a later attempt, perhaps after this same answer.
 */
function saysReplyIsSpent(failure: ProviderFailure): boolean {
  if (failure.privateReplyConsumed !== undefined)
    return failure.privateReplyConsumed;
  // The codes Zernio documents as the same statement.
  return (
    failure.platformSubcode === NOT_A_FOLLOWER ||
    failure.platformSubcode === ALREADY_REPLIED ||
    failure.platformCode === PRIVATE_REPLY_SPENT_CODE
  );
}

/**
 * Whether later answers must leave this one in place. Once a button to a
 * non-follower is refused, or the private reply is spent, a retry fails with
 * "commenter not found" or "not eligible", which hides the cause.
 */
export function isTrueCause(failure: ProviderFailure): boolean {
  return failure.platformSubcode === NOT_A_FOLLOWER || saysReplyIsSpent(failure);
}

export function classifyFailure(failure: ProviderFailure): FailureReason {
  const { status, platformCode, platformSubcode, message = "" } = failure;
  const code = failure.code?.toLowerCase() ?? "";
  if (platformSubcode === NOT_A_FOLLOWER) return "CANNOT_MESSAGE";
  if (saysReplyIsSpent(failure)) return "PRIVATE_REPLY_USED";
  if (
    status === 429 ||
    code === "rate_limited" ||
    (platformCode !== undefined && RATE_LIMIT_CODES.includes(platformCode))
  )
    return "RATE_LIMITED";
  if (status === 401 || platformCode === 190 || LOGIN_CODES.includes(code))
    return "LOGIN_EXPIRED";
  if (
    platformCode === 551 ||
    (platformSubcode !== undefined &&
      CANNOT_MESSAGE_SUBCODES.includes(platformSubcode)) ||
    // Meta words this one as a missing permission. Zernio says it is not.
    (failure.source === "ZERNIO" && platformSubcode === 2534066) ||
    /outside of allowed window|invalid for a private reply|user cannot be found|older than 7 days/i.test(
      message
    )
  )
    return "CANNOT_MESSAGE";
  if (
    status === undefined ||
    status < 400 && platformCode === undefined ||
    status >= 500 ||
    platformCode === 1 ||
    platformCode === 2 ||
    code === "temporarily_unavailable" ||
    code === "idempotency_conflict"
  )
    return "TEMPORARY";
  return "UNKNOWN";
}

/** The failure an error carries, whichever class it has. */
export function failureOf(error: unknown): ProviderFailure | undefined {
  return typeof error === "object" && error !== null && "failure" in error
    ? ((error as { failure?: ProviderFailure }).failure ?? undefined)
    : undefined;
}

export function reasonOf(error: unknown): FailureReason | undefined {
  const failure = failureOf(error);
  return failure && classifyFailure(failure);
}

/** The codes alone, such as "HTTP 400 · platform_api_error · Meta 2/1545133". */
export function failureCodes(failure: ProviderFailure): string {
  return [
    failure.status && `HTTP ${failure.status}`,
    failure.code,
    failure.platformCode !== undefined || failure.platformSubcode !== undefined
      ? `Meta ${failure.platformCode ?? "-"}${failure.platformSubcode === undefined ? "" : `/${failure.platformSubcode}`}`
      : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
}
