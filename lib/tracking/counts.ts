import { Prisma } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";

// Counting in Postgres. The Prisma equivalents returned every click and every
// commenter to Node just to count them, which grows with the workspace.

// createdAt is a UTC `timestamp` without a zone, so compare it to one.
function utc(date: Date) {
  return Prisma.sql`${date.toISOString().slice(0, -1)}::timestamp`;
}

function forAccount(socialAccountId: string | null) {
  return socialAccountId
    ? Prisma.sql`AND "socialAccountId" = ${socialAccountId}`
    : Prisma.empty;
}

// Who a click belongs to. Mirrors clickVisitorKey in ./analytics.
const VISITOR = Prisma.sql`COALESCE('r:' || NULLIF("recipientHash", ''), 'ip:' || NULLIF("ipHash", ''), 'click:' || "id")`;

/** Created within a period; the end is not included. */
function within(start: Date | null, end: Date) {
  return Prisma.sql`${start ? Prisma.sql`AND "createdAt" >= ${utc(start)}` : Prisma.empty}
    AND "createdAt" < ${utc(end)}`;
}

/** Unique clicks in a period: a person counts once per campaign. */
export async function countWorkspaceClicks(
  workspaceId: string,
  socialAccountId: string | null,
  start: Date | null,
  end: Date
): Promise<number> {
  const [row] = await prisma.$queryRaw<[{ count: number }]>`
    SELECT count(*)::int AS count
    FROM (
      SELECT 1
      FROM "LinkClick"
      WHERE "workspaceId" = ${workspaceId} ${forAccount(socialAccountId)}
        ${within(start, end)}
      GROUP BY "automationId", ${VISITOR}
    ) visitors`;
  return row.count;
}

/** Distinct people who have interacted, shown as "contacts". */
export async function countContacts(
  workspaceId: string,
  socialAccountId: string | null
): Promise<number> {
  const [row] = await prisma.$queryRaw<[{ count: number }]>`
    SELECT count(*)::int AS count
    FROM (
      SELECT 1
      FROM "DeliveryLog"
      WHERE "workspaceId" = ${workspaceId} ${forAccount(socialAccountId)}
      GROUP BY "commenterId"
    ) contacts`;
  return row.count;
}

/**
 * Deliveries per status in each bucket. A bucket runs from its start to the
 * next one's, the last one to `end`. Buckets without deliveries are absent.
 */
export async function countDeliveries(
  workspaceId: string,
  socialAccountId: string | null,
  starts: Date[],
  end: Date
): Promise<{ bucket: number; status: string; count: number }[]> {
  return prisma.$queryRaw`
    SELECT width_bucket("createdAt", ARRAY[${Prisma.join(starts.map(utc))}]) - 1 AS bucket,
           "status"::text AS status,
           count(*)::int AS count
    FROM "DeliveryLog"
    WHERE "workspaceId" = ${workspaceId} ${forAccount(socialAccountId)}
      ${within(starts[0], end)}
    GROUP BY 1, 2`;
}
