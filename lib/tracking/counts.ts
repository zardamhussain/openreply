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

/** Unique clicks, overall and for those with a click since `monthStart`. */
export async function countWorkspaceClicks(
  workspaceId: string,
  socialAccountId: string | null,
  monthStart: Date
): Promise<{ total: number; month: number }> {
  const [row] = await prisma.$queryRaw<[{ total: number; month: number }]>`
    SELECT count(*)::int AS total,
           (count(*) FILTER (WHERE last >= ${utc(monthStart)}))::int AS month
    FROM (
      SELECT max("createdAt") AS last
      FROM "LinkClick"
      WHERE "workspaceId" = ${workspaceId} ${forAccount(socialAccountId)}
      GROUP BY "automationId", ${VISITOR}
    ) visitors`;
  return row;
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

/** Sent deliveries at or after each start date, in the order given. */
export async function countSentSince(
  workspaceId: string,
  socialAccountId: string | null,
  starts: Date[]
): Promise<{ total: number; since: number[] }> {
  const columns = starts.map(
    (start) => Prisma.sql`count(*) FILTER (WHERE "createdAt" >= ${utc(start)})`
  );
  const [row] = await prisma.$queryRaw<[{ total: number; since: number[] }]>`
    SELECT count(*)::int AS total,
           ARRAY[${Prisma.join(columns)}]::int[] AS since
    FROM "DeliveryLog"
    WHERE "workspaceId" = ${workspaceId}
      AND "status" = 'SENT' ${forAccount(socialAccountId)}`;
  return row;
}
