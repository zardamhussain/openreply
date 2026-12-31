/**
 * One Instagram account can have two IDs. Meta's Unified Login and Meta's
 * webhooks use the professional account's ID. Zernio usually reports an ID that
 * is scoped to its own app, and it is that one it puts in its account list.
 *
 * - `platformUserId` is the ID of the provider in charge, so calls and webhooks
 *   of that provider match it.
 * - `instagramId` is the professional account's ID, whoever is in charge.
 * - `zernioUserId` is Zernio's ID, also while Meta is in charge.
 *
 * Both of the latter are unique, so one account cannot be connected twice.
 */
import type { Prisma } from "@/app/generated/prisma/client";

export type AccountIds = {
  platformUserId: string;
  instagramId?: string | null;
  zernioUserId?: string | null;
};

export const ACCOUNT_IDS = {
  platformUserId: true,
  instagramId: true,
  zernioUserId: true,
} as const;

/** The form of a professional account's ID. App-scoped IDs start differently. */
export function isProfessionalId(id: string) {
  return /^1784\d{13}$/.test(id);
}

/** Every ID the account itself can appear under, as an author or in a job. */
export function ownIds(account: AccountIds): string[] {
  return [account.platformUserId, account.instagramId, account.zernioUserId].filter(
    (id): id is string => Boolean(id)
  );
}

export function whereAnyId(ids: string[]) {
  return {
    OR: [
      { platformUserId: { in: ids } },
      { instagramId: { in: ids } },
      { zernioUserId: { in: ids } },
    ],
  } satisfies Prisma.SocialAccountWhereInput;
}

/** The ID in Zernio's reports. Before a switch it is the only one stored. */
export function idAtZernio(account: AccountIds) {
  return account.zernioUserId ?? account.platformUserId;
}

/** The account as it is when Zernio answers for it, whoever is in charge. */
export function asZernio<T extends AccountIds>(account: T) {
  return { ...account, provider: "ZERNIO" as const, platformUserId: idAtZernio(account) };
}
