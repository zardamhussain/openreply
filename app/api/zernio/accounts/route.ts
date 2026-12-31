import { NextResponse } from 'next/server';
import { z } from 'zod';
import { whereAnyId } from '@/lib/instagram/account-ids';
import { decryptToken } from '@/lib/meta/oauth';
import { learnInstagramIds } from '@/lib/zernio/learn-instagram-ids';
import { withConnectionLock } from '@/lib/zernio/lock-connection';
import { loadConnection } from '@/lib/zernio/load-connection';
import { listZernioAccounts } from '@/lib/zernio/manage-remote';
import { ConnectionError, readBody, withZernioManagement } from '@/lib/zernio/route-handler';

const PLATFORM_LABEL = { instagram: 'Instagram', threads: 'Threads', youtube: 'YouTube' } as const;
const SOCIAL_PLATFORM = { instagram: 'INSTAGRAM', threads: 'THREADS', youtube: 'YOUTUBE' } as const;

const accountBodySchema = z.object({
  connectionId: z.string().min(1),
  accountId: z.string().min(1),
  platform: z.enum(['instagram', 'threads', 'youtube']).optional().default('instagram'),
});

export const POST = withZernioManagement(async ({ workspaceId }, request) => {
  const { connectionId, accountId, platform } = await readBody(request, accountBodySchema);
  const connection = await loadConnection(workspaceId, connectionId);
  if (!connection.profileId || !connection.webhookId) throw new ConnectionError('Select a profile and finish webhook setup first.');
  const remote = (await listZernioAccounts({ apiKey: connection.apiKey, profileId: connection.profileId, platform })).find(a => a.id === accountId);
  if (!remote) throw new ConnectionError(`That ${PLATFORM_LABEL[platform]} account is not in the selected profile.`, 403);
  if (platform === 'instagram') await learnInstagramIds();
  await withConnectionLock(workspaceId, async tx => {
    const current = await tx.zernioConnection.findFirst({ where: { id: connectionId, workspaceId } });
    if (!current || current.profileId !== connection.profileId || current.webhookId !== connection.webhookId || decryptToken(current.apiKey) !== connection.apiKey) throw new ConnectionError('Connection settings changed. Refresh and try again.');
    const socialPlatform = SOCIAL_PLATFORM[platform];
    // The same Instagram account may be here under Meta's ID for it.
    const found = await tx.socialAccount.findMany({ where: { platform: socialPlatform, ...whereAnyId([remote.platformUserId, ...(remote.instagramId ? [remote.instagramId] : [])]) } });
    if (found.length > 1) throw new ConnectionError('This Instagram account is connected twice. Disconnect one of the two connections, then try again.', 409);
    const existing = found[0];
    if (!existing && platform === 'instagram' && !remote.instagramId && await tx.socialAccount.findFirst({ where: { platform: 'INSTAGRAM', provider: 'META', username: { equals: remote.username, mode: 'insensitive' } } }))
      throw new ConnectionError('An account with this name is already connected through Meta, and Zernio did not say whether it is the same one. Reconnect the account in Zernio, then try again.', 409);
    if (existing?.workspaceId === workspaceId && existing.provider === 'META' && existing.zernioAccountId) throw new ConnectionError('This account is already connected through Meta. Use “Switch back to Zernio” on the account under Instagram Connection.', 409);
    if (existing && (existing.workspaceId !== workspaceId || existing.provider !== 'ZERNIO')) throw new ConnectionError('This account is already connected. Existing connections are not migrated automatically.', 409);
    // The account records the connection it came from, so the right API key
    // answers for it later.
    const ids = { platformUserId: remote.platformUserId, ...(platform === 'instagram' ? { zernioUserId: remote.platformUserId, ...(remote.instagramId ? { instagramId: remote.instagramId } : {}) } : {}) };
    const data = { ...ids, username: remote.username, name: remote.name, zernioAccountId: remote.id, zernioConnectionId: current.id, webhookSubscribed: true };
    if (existing) {
      const updated = await tx.socialAccount.updateMany({
        where: { id: existing.id, workspaceId, provider: 'ZERNIO' }, data,
      });
      if (!updated.count) throw new ConnectionError('This account connection changed. Refresh and try again.', 409);
    } else {
      await tx.socialAccount.create({ data: { ...data, workspaceId, platform: socialPlatform, provider: 'ZERNIO', accessToken: '' } });
    }
  });
  return NextResponse.json({ success: true });
});
