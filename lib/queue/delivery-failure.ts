import { Prisma } from "@/app/generated/prisma/client";
import {
  classifyFailure,
  EXPECTED_REASONS,
  failureOf,
  isTrueCause,
  reasonOf,
  type ProviderFailure,
  type StoredFailure,
} from "@/lib/provider-errors/failure";
import { safeMessage } from "@/lib/provider-errors/redact";

/** For a failure that did not come from Zernio or Meta: clears an older reason. */
const NO_PROVIDER_FAILURE = {
  failureReason: null,
  failure: Prisma.DbNull,
};

/** Without the person's name or their comment, should the provider repeat them. */
function failureWithout(
  error: unknown,
  hide: (string | null | undefined)[]
): ProviderFailure | undefined {
  const failure = failureOf(error);
  return failure && { ...failure, message: safeMessage(failure.message, hide) };
}

/** The DeliveryLog columns that hold the reason of a failed DM. */
export function failureColumns(
  error: unknown,
  hide: (string | null | undefined)[] = []
) {
  const failure = failureWithout(error, hide);
  if (!failure) return NO_PROVIDER_FAILURE;
  return {
    failureReason: classifyFailure(failure),
    failure: failure as unknown as Prisma.InputJsonObject,
  };
}

interface FailureRow {
  failureReason?: string | null;
  failure?: unknown;
}

const storedFailure = (log: FailureRow | null | undefined) =>
  (log?.failure ?? undefined) as StoredFailure | undefined;

/** For an attempt that failed before it reached a provider. */
export function columnsWithoutProvider(log: FailureRow | null | undefined) {
  const stored = storedFailure(log);
  return stored && isTrueCause(stored) ? {} : NO_PROVIDER_FAILURE;
}

/**
 * The columns after another failed attempt. The stored reason stays if it is
 * the true cause, or if this answer only says that the reply is already used.
 * This attempt is then added to it as `latest`.
 */
export function nextFailureColumns({
  log,
  error,
  hide,
  attempt,
}: {
  log: FailureRow | null | undefined;
  error: unknown;
  hide: (string | null | undefined)[];
  attempt: number;
}) {
  const stored = storedFailure(log);
  const keep =
    stored && (isTrueCause(stored) || reasonOf(error) === "PRIVATE_REPLY_USED");
  if (!keep) return failureColumns(error, hide);
  const failure = failureWithout(error, hide);
  if (!failure) return {};
  return {
    failure: {
      ...stored,
      latest: { attempt, ...failure },
    } as unknown as Prisma.InputJsonObject,
  };
}

/** The reason of a failed public reply, which has one column. */
export function publicReplyFailureColumn(
  error: unknown,
  hide: (string | null | undefined)[] = []
) {
  const failure = failureWithout(error, hide);
  return failure
    ? ({
        reason: classifyFailure(failure),
        ...failure,
      } as unknown as Prisma.InputJsonObject)
    : Prisma.DbNull;
}

/** A refusal that follows from Instagram's rules, not a fault to look into. */
export function isExpectedRefusal(error: unknown): boolean {
  const reason = reasonOf(error);
  return reason !== undefined && EXPECTED_REASONS.includes(reason);
}

/**
 * One line of JSON per failed send. It never holds message text, comment text
 * or a person's name.
 */
export function logDeliveryFailure({
  leg,
  accountId,
  campaignId,
  commentId,
  attempt,
  error,
  hide = [],
}: {
  leg: "dm" | "public_reply" | "button_tap" | "follow_prompt" | "follow_up" | "keyword_dm" | "threads_reply";
  accountId: string;
  campaignId: string;
  commentId: string | null;
  attempt: number;
  error: unknown;
  hide?: (string | null | undefined)[];
}): void {
  const failure = failureWithout(error, hide);
  console.error(
    `[DM Worker] delivery_failed ${JSON.stringify({
      leg,
      accountId,
      campaignId,
      commentId,
      attempt,
      reason: failure ? classifyFailure(failure) : "NOT_FROM_PROVIDER",
      // Another error's text could quote data, so only its class is logged.
      ...(failure ?? { error: error instanceof Error ? error.name : "unknown" }),
    })}`
  );
}
