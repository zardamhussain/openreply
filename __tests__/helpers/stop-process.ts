import type { PrismaClient } from "@/app/generated/prisma/client";

/**
 * What the database sees when a process stops in the middle of a transaction:
 * its connection goes away. The code of that "process" has to be waiting for
 * an answer that never comes, so that it does nothing more either.
 */
export async function loseOpenTransactions(db: PrismaClient) {
  for (let tries = 0; tries < 200; tries++) {
    const rows = await db.$queryRaw<{ pid: number }[]>`
      SELECT DISTINCT a.pid, pg_terminate_backend(a.pid)
      FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid
      WHERE a.state = 'idle in transaction' AND a.pid <> pg_backend_pid()
        AND l.relation IN ('"SocialAccount"'::regclass, '"ScheduledPostTarget"'::regclass)`;
    if (rows.length) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("No transaction was open.");
}
