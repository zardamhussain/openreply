import { beforeEach, describe, expect, it, vi } from 'vitest';
const request = vi.hoisted(() => vi.fn());
vi.mock('@/lib/zernio/client', () => ({ zernioRequest: request }));
import { listInstagramAccounts, listThreadsAccounts, ensureWebhook } from '@/lib/zernio/manage-remote';

beforeEach(() => request.mockReset());
describe('Zernio workspace management', () => {
  it('rejects accounts outside the selected profile even if the upstream filter leaks them', async () => {
    request.mockResolvedValue({ accounts: [
      { _id: 'a', platform: 'instagram', profileId: { _id: 'p' }, platformUserId: 'ig1', username: 'mine', isActive: true },
      { _id: 'b', platform: 'instagram', profileId: 'other', platformUserId: 'ig2', username: 'other', isActive: true },
      { _id: 'c', platform: 'facebook', profileId: 'p', platformUserId: 'fb', username: 'page', isActive: true },
    ] });
    expect(await listInstagramAccounts({ apiKey: 'key', profileId: 'p' })).toEqual([{ id: 'a', platformUserId: 'ig1', username: 'mine', name: null }]);
  });
  it('lists the Threads accounts of the profile separately', async () => {
    request.mockResolvedValue({ accounts: [
      { _id: 'a', platform: 'instagram', profileId: { _id: 'p' }, platformUserId: 'ig1', username: 'mine', isActive: true },
      { _id: 't', platform: 'threads', profileId: { _id: 'p' }, platformUserId: 'th1', username: 'brand', isActive: true },
    ] });
    expect(await listThreadsAccounts({ apiKey: 'key', profileId: 'p' })).toEqual([{ id: 't', platformUserId: 'th1', username: 'brand', name: null }]);
  });
  it('reuses only this installation webhook and preserves other subscriptions', async () => {
    request.mockResolvedValueOnce({ webhooks: [{ _id: 'other', url: 'https://customer.example/hook' }, { _id: 'ours', url: 'https://open.example/api/zernio/webhook/ws/zc_1' }] }).mockResolvedValueOnce({});
    expect(await ensureWebhook({ apiKey: 'key', workspaceId: 'ws', secret: 'secret', baseUrl: 'https://open.example', connectionId: 'zc_1' })).toBe('ours');
    expect(request.mock.calls[1][0]).toMatchObject({ method: 'PUT', body: { _id: 'ours', secret: 'secret', isActive: true, events: ['comment.received', 'message.received', 'message.read', 'post.platform.published', 'post.platform.failed', 'post.published', 'post.partial', 'post.failed', 'post.cancelled'] } });
    expect(request.mock.calls).toHaveLength(2);
  });
  it('creates a distinct subscription when only unrelated webhooks exist', async () => {
    request.mockResolvedValueOnce({ webhooks: [{ _id: 'other', url: 'https://customer.example/hook' }] }).mockResolvedValueOnce({ webhook: { _id: 'new' } });
    expect(await ensureWebhook({ apiKey: 'key', workspaceId: 'ws', secret: 'secret', baseUrl: 'https://open.example', connectionId: 'zc_1' })).toBe('new');
    expect(request.mock.calls[1][0]).toMatchObject({ method: 'POST', body: { url: 'https://open.example/api/zernio/webhook/ws/zc_1' } });
  });
});

it('moves the saved installation webhook when the public base URL changes', async () => {
  request.mockResolvedValueOnce({ webhooks: [
    { _id: 'unrelated', url: 'https://customer.example/hook' },
    { _id: 'ours', url: 'https://old.example/api/zernio/webhook/ws' },
  ] }).mockResolvedValueOnce({});
  await ensureWebhook({ apiKey: 'key', workspaceId: 'ws', secret: 'secret', baseUrl: 'https://new.example', connectionId: 'zc_1', webhookId: 'ours' });
  expect(request.mock.calls[1][0]).toMatchObject({ method: 'PUT', body: { _id: 'ours', url: 'https://new.example/api/zernio/webhook/ws/zc_1' } });
  expect(request).toHaveBeenCalledTimes(2);
});
