import { z } from 'zod';
import { isProfessionalId } from '@/lib/instagram/account-ids';
import { zernioRequest } from './client';

const profilesSchema = z.object({ profiles: z.array(z.object({ _id: z.string(), name: z.string() })) });
const accountsSchema = z.object({ accounts: z.array(z.object({
  _id: z.string(), platform: z.string(), profileId: z.union([z.string(), z.object({ _id: z.string() })]),
  platformUserId: z.string().optional(), username: z.string(), displayName: z.string().nullish(), isActive: z.boolean().optional(),
  metadata: z.object({ instagramScopedId: z.union([z.string(), z.number().transform(String)]).optional().catch(undefined), loginMethod: z.string().optional().catch(undefined) }).nullish().catch(null),
})) });
const webhooksSchema = z.object({ webhooks: z.array(z.object({ _id: z.string(), url: z.string() })) });
const EVENTS = ['comment.received', 'message.received', 'message.read', 'post.platform.published', 'post.platform.failed', 'post.published', 'post.partial', 'post.failed', 'post.cancelled'];

export async function listProfiles(apiKey: string) {
  const data = profilesSchema.parse(await zernioRequest({ apiKey, path: '/profiles' }));
  return data.profiles.map(p => ({ id: p._id, name: p.name }));
}

/** The platforms OpenReply reads accounts for through Zernio. */
export type ZernioPlatform = 'instagram' | 'threads' | 'youtube';

export type ZernioRemoteAccount = {
  id: string;
  platformUserId: string;
  username: string;
  name: string | null;
  /** Instagram only: Meta's ID of the professional account, if Zernio gave it. */
  instagramId?: string;
};

/**
 * Zernio connects Instagram in two ways. With Instagram's own login,
 * `platformUserId` is scoped to Zernio's app and the professional account's ID
 * is in the metadata, under a name that suggests the opposite. With Facebook
 * Login, `platformUserId` is the professional account's ID itself.
 * https://docs.zernio.com/accounts/list-accounts
 */
function professionalId({ platformUserId, metadata }: z.infer<typeof accountsSchema>['accounts'][number]) {
  const named = metadata?.instagramScopedId;
  if (named && (named !== platformUserId || isProfessionalId(named))) return named;
  if (platformUserId && (metadata?.loginMethod === 'facebook_login' || isProfessionalId(platformUserId))) return platformUserId;
  return undefined;
}

/**
 * The accounts of a Zernio profile on one platform.
 *
 * Zernio serves every platform's accounts the same way, so one call covers
 * all of them. `platformUserId` is the platform's own id for the account: an
 * Instagram id for Instagram (see `professionalId`), the Threads user id for Threads, the channel id
 * for YouTube.
 */
export async function listZernioAccounts({ apiKey, profileId, platform }: { apiKey: string; profileId: string; platform: ZernioPlatform }): Promise<ZernioRemoteAccount[]> {
  const data = accountsSchema.parse(await zernioRequest({ apiKey, path: `/accounts?profileId=${encodeURIComponent(profileId)}&platform=${platform}` }));
  return data.accounts.filter(a => a.platform === platform && a.isActive !== false && a.platformUserId && (typeof a.profileId === 'string' ? a.profileId : a.profileId._id) === profileId)
    .map(a => ({ id: a._id, platformUserId: a.platformUserId!, username: a.username, name: a.displayName ?? null, ...(platform === 'instagram' ? { instagramId: professionalId(a) } : {}) }));
}

export async function listInstagramAccounts({ apiKey, profileId }: { apiKey: string; profileId: string }) {
  return listZernioAccounts({ apiKey, profileId, platform: 'instagram' });
}

export async function listThreadsAccounts({ apiKey, profileId }: { apiKey: string; profileId: string }) {
  return listZernioAccounts({ apiKey, profileId, platform: 'threads' });
}

export async function listYoutubeAccounts({ apiKey, profileId }: { apiKey: string; profileId: string }) {
  return listZernioAccounts({ apiKey, profileId, platform: 'youtube' });
}

export async function listWebhooks(apiKey: string) {
  return webhooksSchema.parse(await zernioRequest({ apiKey, path: '/webhooks/settings' })).webhooks;
}

export function webhookUrl({ baseUrl, workspaceId, connectionId }: { baseUrl: string; workspaceId: string; connectionId: string }) {
  return new URL(`/api/zernio/webhook/${encodeURIComponent(workspaceId)}/${encodeURIComponent(connectionId)}`, baseUrl).toString();
}

export async function ensureWebhook({ apiKey, workspaceId, connectionId, secret, baseUrl, webhookId }: {
  apiKey: string; workspaceId: string; connectionId: string; secret: string; baseUrl: string; webhookId?: string | null;
}) {
  const url = webhookUrl({ baseUrl, workspaceId, connectionId });
  const webhooks = await listWebhooks(apiKey);
  const existing = webhooks.find(w => w._id === webhookId) ?? webhooks.find(w => w.url === url);
  const body = { name: 'OpenReply', url, secret, events: EVENTS, isActive: true };
  if (existing) {
    await zernioRequest({ apiKey, path: '/webhooks/settings', method: 'PUT', body: { ...body, _id: existing._id } });
    return existing._id;
  }
  const result = z.object({ webhook: z.object({ _id: z.string() }) }).parse(
    await zernioRequest({ apiKey, path: '/webhooks/settings', method: 'POST', body }),
  );
  return result.webhook._id;
}
