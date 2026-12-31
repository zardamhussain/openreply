import { prisma } from '@/lib/db/client';
import { decryptToken } from '@/lib/meta/oauth';
import { idAtZernio } from '@/lib/instagram/account-ids';
import { listInstagramAccounts } from './manage-remote';

const AT_ONCE = 5;

/**
 * Ask Zernio for Meta's ID of every Instagram account that does not have it
 * yet, in all workspaces, and store it. Accounts imported before OpenReply kept
 * that ID have only Zernio's own, and could otherwise be connected again
 * through Meta without anyone noticing.
 *
 * Each connection is asked once. One that does not answer is skipped.
 */
export async function learnInstagramIds() {
  const accounts = await prisma.socialAccount.findMany({
    where: { platform: 'INSTAGRAM', provider: 'ZERNIO', instagramId: null, zernioAccountId: { not: null } },
    select: {
      id: true, workspaceId: true, platformUserId: true, zernioUserId: true, zernioAccountId: true,
      zernioConnection: { select: { id: true, workspaceId: true, apiKey: true, profileId: true } },
    },
  });
  const connections = new Map(accounts.flatMap(({ zernioConnection: c }) => (c?.profileId ? [[c.id, c] as const] : [])));
  const waiting = [...connections.values()];
  const work = async () => {
    for (let c = waiting.pop(); c; c = waiting.pop()) {
      const { id } = c;
      try {
        const remotes = await listInstagramAccounts({ apiKey: decryptToken(c.apiKey), profileId: c.profileId! });
        for (const account of accounts.filter(a => a.zernioConnection?.id === id && a.workspaceId === c!.workspaceId)) {
          const remote = remotes.find(r => r.id === account.zernioAccountId && r.platformUserId === idAtZernio(account));
          if (!remote?.instagramId) continue;
          await prisma.socialAccount.updateMany({
            where: { id: account.id, platformUserId: account.platformUserId, instagramId: null },
            data: { instagramId: remote.instagramId },
          }).catch(() => {
            // Unique: another row has it. The account is connected twice already.
            console.warn('[Zernio] Account', account.id, 'is the same Instagram account as another connection');
          });
        }
      } catch {
        console.warn('[Zernio] Could not read the Instagram IDs of connection', id);
      }
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, work));
}
