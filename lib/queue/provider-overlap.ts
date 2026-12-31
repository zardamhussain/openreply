/**
 * An Instagram account can have the same message or button tap reported twice:
 * by Zernio and Meta after it was moved from one to the other, or by both Meta
 * logins if the older one could not be unsubscribed. The two reports have
 * different IDs, so the job ID cannot tell. Comments keep one ID and do not
 * need this.
 */
import { createHash } from "node:crypto";
import { prisma } from "@/lib/db/client";
import { getRedisConnection } from "./client";

/** How far apart Zernio and Meta may say that one person's event happened. */
const SAME_EVENT_MS = 30_000;
/** The same, when nothing but the content and the time can be compared. */
const SAME_MOMENT_MS = 2_000;
const KEEP_SECONDS = 60 * 60;

/** Events from just before a switch may arrive this long after it. */
const LATE_MS = 10 * 60_000;
/** Clocks differ a little. */
const CLOCK_MS = 10_000;

/**
 * How long an event from the side that is not in charge waits, so that the
 * side in charge can report it first.
 */
export const OTHER_SIDE_DELAY_MS = 10_000;

export type EventSource = "META" | "ZERNIO";
export type EventReport = {
  /** The message text or the button's payload. */
  content: string;
  userId: string;
  source: EventSource;
  /** When it was sent or tapped, in milliseconds. */
  at: number;
  mid?: string;
};
export type OverlapAccount = {
  id: string;
  zernioAccountId: string | null;
  metaLogin: string | null;
  /** Whether Zernio and Meta know people by the same IDs. Null: not known yet. */
  personIdsMatch: boolean | null;
};

const hash = (text: string) => createHash("sha256").update(text).digest("hex");

/** Whether something sent then can have been missed by both sides in a switch. */
export function sentBeforeSwitch(at: number | undefined, changedAt: Date | null) {
  return (
    at !== undefined &&
    changedAt !== null &&
    at <= changedAt.getTime() + CLOCK_MS &&
    Date.now() <= changedAt.getTime() + LATE_MS
  );
}

const momentKey = (accountId: string, source: EventSource, content: string, moment: number) =>
  `provider-moment:${accountId}:${source}:${hash(content.trim())}:${moment}`;

/** The other side reported the same content at the same time, for anyone. */
async function otherSideReportedThen(accountId: string, { content, source, at }: EventReport) {
  const redis = getRedisConnection();
  const other = source === "META" ? "ZERNIO" : "META";
  const moment = Math.floor(at / SAME_MOMENT_MS);
  const found = await Promise.all(
    [moment - 1, moment, moment + 1].map((m) => redis.get(momentKey(accountId, other, content, m)))
  );
  return found.some(Boolean);
}

/**
 * Take this event for answering. False when it was taken already: by the other
 * provider, or by the other Meta login.
 */
export async function takeEvent(account: OverlapAccount, event: EventReport): Promise<boolean> {
  const { source, at, mid = "" } = event;
  const redis = getRedisConnection();
  const key = `provider-overlap:${account.id}:${hash(`${event.userId}\n${event.content.trim()}`)}`;
  const value = `${source}:${at}:${mid}`;

  /** The same person, words and time under this key, reported another way. */
  const isRepeat = async (first: string | null) => {
    if (!first) return false;
    const [firstSource, firstAt, ...rest] = first.split(":");
    const apart = Math.abs(at - Number(firstAt));
    if (firstSource !== source) {
      if (apart >= SAME_EVENT_MS) return false;
      // Both sides named the same person, so their IDs do match.
      if (account.personIdsMatch === null)
        await prisma.socialAccount.updateMany({
          where: { id: account.id, personIdsMatch: null },
          data: { personIdsMatch: true },
        });
      return true;
    }
    // Two Meta logins. The same message ID is Meta delivering once more after
    // an error, and must go through.
    return source === "META" && rest.join(":") !== mid && apart < SAME_MOMENT_MS;
  };

  if (await isRepeat(await redis.get(key))) return false;
  // Until the two sides are known to use the same person IDs, a different ID
  // proves nothing: the same words at the same moment count as one event.
  const bothSides = Boolean(account.zernioAccountId && account.metaLogin);
  if (bothSides && account.personIdsMatch !== true && (await otherSideReportedThen(account.id, event)))
    return false;
  if (!(await redis.set(key, value, "EX", KEEP_SECONDS, "NX"))) {
    // Reported just now, or an older event of the same person.
    if (await isRepeat(await redis.get(key))) return false;
    await redis.set(key, value, "EX", KEEP_SECONDS);
  }
  if (account.zernioAccountId)
    await redis.set(
      momentKey(account.id, source, event.content, Math.floor(at / SAME_MOMENT_MS)),
      "1", "EX", KEEP_SECONDS
    );
  return true;
}

/**
 * For a queued event from the side that is not in charge, once it has waited:
 * whether it still needs an answer.
 */
export async function stillUnanswered(accountId: string | undefined, event: EventReport) {
  const account = await prisma.socialAccount.findUnique({
    where: { id: accountId ?? "" },
    select: { id: true, zernioAccountId: true, metaLogin: true, personIdsMatch: true },
  });
  // As in process-webhook.ts: Zernio cannot reach someone only Meta knows.
  if (!account || (account.personIdsMatch === false && event.source === "META")) return false;
  return takeEvent(account, event);
}
