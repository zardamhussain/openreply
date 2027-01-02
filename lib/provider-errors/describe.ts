import type { StaticMessageKey } from "@/lib/i18n/core";
import { safeMessage } from "./redact";
import {
  classifyFailure,
  failureCodes,
  NOT_A_FOLLOWER,
  WINDOW_CLOSED,
  type FailureReason,
  type ProviderFailure,
  type StoredFailure,
} from "./failure";

const SENTENCES = {
  CANNOT_MESSAGE: "Instagram does not let this account message this person.",
  PRIVATE_REPLY_USED:
    "Instagram allows one private reply per comment, and it is already used.",
  RATE_LIMITED: "Too many requests were sent in a short time.",
  LOGIN_EXPIRED:
    "The account's login no longer works. Reconnect the account in Settings.",
  TEMPORARY: "Instagram or Zernio had a temporary problem.",
  UNKNOWN: "The request was refused without a clear reason.",
} as const satisfies Record<FailureReason, StaticMessageKey>;

/** One plain sentence. English here; pass it to `t` to translate it. */
export function failureSentence(
  reason: FailureReason,
  failure?: Pick<ProviderFailure, "platformSubcode"> | null
): StaticMessageKey {
  if (failure?.platformSubcode === NOT_A_FOLLOWER)
    return "Instagram refused a message with a button, because this person does not follow the account.";
  if (WINDOW_CLOSED.includes(failure?.platformSubcode ?? 0))
    return "Instagram's 24-hour window for messaging this person has closed.";
  return SENTENCES[reason] ?? SENTENCES.UNKNOWN;
}

/** What the detail line shows: the codes, the provider's text, the trace ID. */
export function failureDetail(failure: ProviderFailure): string {
  return [failureCodes(failure), failure.message, failure.traceId]
    .filter(Boolean)
    .join(" · ");
}

/** For event messages and logs, which are kept in English. */
export function failureSummary(failure: ProviderFailure): string {
  const codes = failureCodes(failure);
  const sentence = failureSentence(classifyFailure(failure), failure);
  return codes ? `${sentence} (${codes})` : sentence;
}

interface DeliveryFailureRow {
  failureReason?: string | null;
  failure?: StoredFailure | null;
  errorMessage: string | null;
  deliveryUnconfirmed?: boolean;
}

/**
 * The sentence and detail for a failed delivery. Rows from before reasons were
 * stored have only the error text, so the codes in it are used where present.
 */
export function describeDelivery(row: DeliveryFailureRow): {
  sentence: StaticMessageKey;
  detail: string | null;
  /** The latest attempt, if it failed differently from the one shown. */
  latest?: { attempt: number; codes: string };
} {
  const latest = row.failure?.latest;
  return {
    ...describeCause(row),
    ...(latest
      ? { latest: { attempt: latest.attempt, codes: failureDetail(latest) } }
      : {}),
  };
}

function describeCause(row: DeliveryFailureRow): {
  sentence: StaticMessageKey;
  detail: string | null;
} {
  const old = row.errorMessage ?? "";
  const failure = row.failure ?? readOldError(old);
  const reason =
    (row.failureReason as FailureReason | null | undefined) ??
    (failure && classifyFailure(failure));
  const detail = row.failure ? failureDetail(row.failure) : safeMessage(old) ?? null;
  if (
    row.deliveryUnconfirmed &&
    (!reason || reason === "TEMPORARY" || reason === "UNKNOWN")
  )
    return {
      sentence:
        "It is not certain that this message arrived, so it was not sent again. Check the Instagram inbox.",
      detail,
    };
  if (reason) {
    // The old text kept only the status, so "without a clear reason" would
    // blame the provider for what was not recorded here.
    if (!row.failure && reason === "UNKNOWN")
      return {
        sentence: "The request was refused. The reason was not recorded.",
        detail,
      };
    return { sentence: failureSentence(reason, failure), detail };
  }
  return { sentence: "The message could not be sent.", detail };
}

function readOldError(text: string): ProviderFailure | undefined {
  const zernio = /Zernio request failed \(HTTP (\d{3})\)/.exec(text);
  if (zernio) return { source: "ZERNIO", status: Number(zernio[1]) };
  const meta = /\[code=(-?\d+) sub=(\d+|-) /.exec(text);
  if (!meta) return undefined;
  return {
    source: "META",
    status: 400,
    platformCode: Number(meta[1]),
    ...(meta[2] === "-" ? {} : { platformSubcode: Number(meta[2]) }),
    message: text,
  };
}
