import { Prisma } from "@/app/generated/prisma/client";
import {
  classifyFailure,
  EXPECTED_REASONS,
  failureOf,
  isFinalRefusal,
  reasonOf,
  type ProviderFailure,
} from "@/lib/provider-errors/failure";
import { safeMessage } from "@/lib/provider-errors/redact";

/** For a failure that did not come from Zernio or Meta: clears an older reason. */
export const NO_PROVIDER_FAILURE = {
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

/** The same for the public reply, which has one column. */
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
      final: isFinalRefusal(failure),
      // Another error's text could quote data, so only its class is logged.
      ...(failure ?? { error: error instanceof Error ? error.name : "unknown" }),
    })}`
  );
}
