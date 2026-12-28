jest.mock('@/lib/auth/client-token', () => ({ getClientAuthHeaders: async () => ({ Authorization: 'Bearer t' }) }));
jest.mock('@/lib/runtime-config', () => ({ getApiUrl: () => 'https://api.test' }));
jest.mock('@/lib/logger-client', () => ({ logger: { warn: jest.fn(), error: jest.fn() } }));
const mockReport = jest.fn();
jest.mock('@/lib/errors/reporter', () => ({ reportError: (...args: unknown[]) => mockReport(...args) }));

import { getItemCollaborators, inviteCollaborators, saveCollaborationSettings } from '../api';
import type { CollaboratorRow } from '../field';

const answer = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });
const list = (revision: string, extra: object = {}) => answer(200, { success: true, data: { revision, limit: 10, collaborators: [], ...extra } });
const rows: CollaboratorRow[] = [{ channel: { id: 'b', name: 'B' }, state: 'new', analytics: true }];
const fetchMock = jest.fn();
const sent = (call: number) => ({ url: fetchMock.mock.calls[call][0], method: fetchMock.mock.calls[call][1].method, body: fetchMock.mock.calls[call][1].body && JSON.parse(fetchMock.mock.calls[call][1].body) });

beforeEach(() => {
  jest.resetAllMocks();
  global.fetch = fetchMock as never;
});

describe('inviting the channels chosen while uploading', () => {
  it('saves the list on the revision it read', async () => {
    fetchMock.mockResolvedValueOnce(list('r1')).mockResolvedValueOnce(list('r2'));
    await expect(inviteCollaborators('a', 'v1', rows, [])).resolves.toBe('invited');
    expect(sent(1)).toEqual({ url: 'https://api.test/api/videos/v1/collaborators', method: 'PUT', body: { revision: 'r1', collaborators: [{ channelId: 'b', analytics: true }] } });
  });

  it('says when a channel can’t be invited', async () => {
    fetchMock.mockResolvedValueOnce(list('r1')).mockResolvedValueOnce(list('r2', { refused: [{ channelId: 'b', code: 'cannot_invite' }] }));
    await expect(inviteCollaborators('a', 'v1', rows, [])).resolves.toBe('refused');
    expect(mockReport).not.toHaveBeenCalled();
  });

  it('tries again after a lost connection, a 503 and a changed list', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(answer(503, { code: 'service_unavailable' }))
      .mockResolvedValueOnce(list('r1')).mockResolvedValueOnce(answer(409, { code: 'changed_elsewhere' }))
      .mockResolvedValueOnce(list('r3')).mockResolvedValueOnce(list('r4'));
    await expect(inviteCollaborators('a', 'v1', rows, [0, 0, 0])).resolves.toBe('invited');
    expect(sent(5).body.revision).toBe('r3');
  });

  it('gives up at once on a refusal, and in the end on a failure, and reports it', async () => {
    fetchMock.mockResolvedValue(answer(429, { code: 'rate_limited' }));
    await expect(inviteCollaborators('a', 'v1', rows, [0, 0])).resolves.toBe('failed');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fetchMock.mockResolvedValue(answer(500, null));
    await expect(inviteCollaborators('a', 'v1', rows, [0, 0])).resolves.toBe('failed');
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(mockReport).toHaveBeenCalledTimes(2);
  });
});

it('reads a recording’s collaborators from the stream', async () => {
  fetchMock.mockResolvedValue(list('r1'));
  await getItemCollaborators('a', { id: 's1', kind: 'stream' });
  expect(sent(0).url).toBe('https://api.test/api/live-streams/s1/collaborators');
});

it('allows more channels again than one request takes', async () => {
  fetchMock.mockResolvedValue(answer(200, { success: true, data: { showInTabs: true } }));
  await saveCollaborationSettings('a', { showInTabs: true, allowChannels: Array.from({ length: 120 }, (_, i) => `c${i}`) });
  expect(fetchMock.mock.calls.map((_, i) => sent(i).body.allowChannels.length)).toEqual([50, 50, 20]);
  expect(sent(1).body.showInTabs).toBeUndefined();
});
