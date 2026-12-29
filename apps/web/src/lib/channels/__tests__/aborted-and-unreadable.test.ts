/**
 * A page left while the answer's body was still arriving was reported as "http 200" (Studio edit
 * page). An abort is not a failure; an answer that can't be read is one, with its own reason.
 */
jest.mock('@/lib/runtime-config', () => ({ getApiUrl: () => 'https://api.test' }));
jest.mock('@/lib/auth/client-token', () => ({ fetchClientAuthInfo: async () => ({ accessToken: 'tok-1', channelId: null, userId: 'usr_1' }) }));
const mockReport = jest.fn();
jest.mock('../report', () => ({ reportChannelListFailure: (e: unknown) => mockReport(e) }));

import { fetchChannelAccess } from '../access';
import { acceptInvite, declineInvite, loadMyInvites, loadTeam, removeTeamMember } from '../team';
import { acceptMove, declineMove, loadMoveState, makeMoveOffer, searchMoveReceivers, withdrawMove } from '../moves';

const abort = () => Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
const answer = (status: number, json: () => Promise<unknown>) => ({ status, ok: status >= 200 && status < 300, json }) as Response;
const unreadable = (status = 200) => answer(status, async () => { throw new SyntaxError('Unexpected end of JSON input'); });

let fetchMock: jest.Mock;
beforeEach(() => {
  mockReport.mockReset();
  fetchMock = jest.fn();
  global.fetch = fetchMock as unknown as typeof fetch;
});

const reads: Array<[string, () => Promise<unknown>]> = [
  ['channel list', () => fetchChannelAccess('usr_1')],
  ['team', () => loadTeam('ch_1')],
  ['channel moves', () => loadMoveState('ch_1')],
];

describe('the page is left', () => {
  it.each(reads)('%s: while the body is read, the abort is thrown on and not reported', async (_name, load) => {
    fetchMock.mockResolvedValue(answer(200, async () => { throw abort(); }));
    await expect(load()).rejects.toMatchObject({ name: 'AbortError' });
    expect(mockReport).not.toHaveBeenCalled();
  });

  it.each(reads)('%s: before any answer, too', async (_name, load) => {
    fetchMock.mockRejectedValue(abort());
    await expect(load()).rejects.toMatchObject({ name: 'AbortError' });
    expect(mockReport).not.toHaveBeenCalled();
  });

  it.each<[string, (signal: AbortSignal) => Promise<unknown>]>([
    ['channel list', (signal) => fetchChannelAccess('usr_1', signal)],
    ['move receivers', (signal) => searchMoveReceivers('ch_1', 'om', signal)],
  ])('%s: the caller\'s own signal counts, whatever error the browser gives', async (_name, load) => {
    const controller = new AbortController();
    const cut = new TypeError('Load failed');
    fetchMock.mockResolvedValue(answer(200, async () => { controller.abort(); throw cut; }));
    await expect(load(controller.signal)).rejects.toBe(cut);
    expect(mockReport).not.toHaveBeenCalled();
  });
});

describe('an answer that cannot be read', () => {
  it('channel list: its own reason, not http 200', async () => {
    fetchMock.mockResolvedValue(unreadable());
    await expect(fetchChannelAccess('usr_1')).rejects.toMatchObject({ name: 'ChannelAccessError', reason: 'unreadable', status: 200 });
    expect(mockReport.mock.calls).toEqual([[{ reason: 'unreadable', status: 200 }]]);
  });

  it('channel list: an answer without a list, too', async () => {
    fetchMock.mockResolvedValue(answer(200, async () => ({ success: true })));
    await expect(fetchChannelAccess('usr_1')).rejects.toMatchObject({ reason: 'unreadable' });
  });

  it.each<[string, string, () => Promise<unknown>, object]>([
    ['team', 'team-load', () => loadTeam('ch_1'), { name: 'TeamError', code: 'unknown' }],
    ['my invitations', 'invites-load', () => loadMyInvites(), { name: 'TeamError', code: 'unknown' }],
    ['accepted invitation', 'invite-accept', () => acceptInvite('i1'), { name: 'TeamError', code: 'unknown' }],
    ['channel moves', 'move-state', () => loadMoveState('ch_1'), { name: 'MoveApiError', code: 'service_unavailable' }],
    ['move receivers', 'move-receivers', () => searchMoveReceivers('ch_1', ''), { name: 'MoveApiError', code: 'service_unavailable' }],
  ])('%s: reported once and thrown as the usual error', async (_name, action, load, error) => {
    fetchMock.mockResolvedValue(unreadable());
    await expect(load()).rejects.toMatchObject(error);
    expect(mockReport.mock.calls).toEqual([[{ reason: 'unreadable', status: 200, action }]]);
  });

  it.each<[string, () => Promise<void>]>([
    ['decline an invitation', () => declineInvite('i1')],
    ['remove a member', () => removeTeamMember('ch_1', 'usr_2')],
    ['offer a move', () => makeMoveOffer('ch_1', { toUserId: 'usr_2', confirm: '@a', keepContactEmail: false })],
    ['accept a move', () => acceptMove('o1')],
    ['decline a move', () => declineMove('o1')],
    ['withdraw a move', () => withdrawMove('o1')],
  ])('%s: done all the same, nobody reads the answer', async (_name, act) => {
    fetchMock.mockResolvedValue(unreadable());
    await expect(act()).resolves.toBeUndefined();
    fetchMock.mockResolvedValue(answer(200, async () => { throw abort(); }));
    await expect(act()).resolves.toBeUndefined();
    expect(mockReport).not.toHaveBeenCalled();
  });

  it.each(reads)('%s: an error page from a gateway stays an http failure', async (_name, load) => {
    fetchMock.mockResolvedValue(unreadable(502));
    await expect(load()).rejects.toMatchObject({ status: 502 });
    expect(mockReport).toHaveBeenCalledTimes(1);
    expect(mockReport).toHaveBeenCalledWith(expect.objectContaining({ reason: 'http', status: 502 }));
  });
});

describe('the retry after a 401 loses the network', () => {
  it('channel list: a network failure like the first request\'s, reported once', async () => {
    fetchMock.mockResolvedValueOnce(answer(401, async () => ({}))).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(fetchChannelAccess('usr_1')).rejects.toMatchObject({ name: 'ChannelAccessError', reason: 'network' });
    expect(mockReport.mock.calls).toEqual([[{ reason: 'network', status: undefined }]]);
  });

  it('channel list: an abort there is thrown on', async () => {
    fetchMock.mockResolvedValueOnce(answer(401, async () => ({}))).mockRejectedValueOnce(abort());
    await expect(fetchChannelAccess('usr_1')).rejects.toMatchObject({ name: 'AbortError' });
    expect(mockReport).not.toHaveBeenCalled();
  });
});
