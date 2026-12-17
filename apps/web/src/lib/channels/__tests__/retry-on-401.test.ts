/**
 * #2199: api-videos sometimes answered 401 to a valid token (its key fetch failed, not the
 * token). The token endpoint then hands back the same, still valid token, and the old retry
 * only ran with a different one, so the channel list failed and was reported. One retry
 * happens whatever token comes back; a second 401 is still an error.
 */
const mockAuthInfo = jest.fn();
jest.mock('@/lib/runtime-config', () => ({ getApiUrl: () => 'https://api.test' }));
jest.mock('@/lib/auth/client-token', () => ({ fetchClientAuthInfo: (force?: boolean) => mockAuthInfo(force) }));
const mockReport = jest.fn();
jest.mock('../report', () => ({ reportChannelListFailure: (e: unknown) => mockReport(e) }));

import { fetchChannelAccess } from '../access';
import { loadTeam } from '../team';
import { loadMoveState } from '../moves';

const TOKEN = { accessToken: 'tok-1', channelId: null, userId: 'usr_1' };
const json = (status: number, body: unknown) => ({ status, ok: status >= 200 && status < 300, json: async () => body }) as Response;

let fetchMock: jest.Mock;
beforeEach(() => {
  mockAuthInfo.mockReset().mockResolvedValue(TOKEN);
  mockReport.mockReset();
  fetchMock = jest.fn();
  global.fetch = fetchMock as unknown as typeof fetch;
});

describe('a 401 for a token the server could not check is retried once, with the same token', () => {
  it('channel list', async () => {
    fetchMock.mockResolvedValueOnce(json(401, {})).mockResolvedValueOnce(json(200, { data: [{ id: 'ch_1' }] }));
    await expect(fetchChannelAccess('usr_1')).resolves.toEqual([{ id: 'ch_1' }]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mockAuthInfo).toHaveBeenLastCalledWith(true);
    expect(mockReport).not.toHaveBeenCalled();
  });

  it('team', async () => {
    fetchMock.mockResolvedValueOnce(json(401, {})).mockResolvedValueOnce(json(200, { success: true, data: { members: [] } }));
    await expect(loadTeam('ch_1')).resolves.toEqual({ members: [] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('channel moves', async () => {
    fetchMock.mockResolvedValueOnce(json(401, {})).mockResolvedValueOnce(json(200, { success: true, data: { offers: [] } }));
    await expect(loadMoveState('ch_1')).resolves.toEqual({ offers: [] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('only once: a second 401 is reported as before', async () => {
    fetchMock.mockResolvedValue(json(401, {}));
    await expect(fetchChannelAccess('usr_1')).rejects.toMatchObject({ reason: 'http', status: 401 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mockReport).toHaveBeenCalledWith({ reason: 'http', status: 401 });
  });

  it('signed out on the retry: no second request', async () => {
    mockAuthInfo.mockResolvedValueOnce(TOKEN).mockResolvedValueOnce({ accessToken: null, channelId: null });
    fetchMock.mockResolvedValue(json(401, {}));
    await expect(loadTeam('ch_1')).rejects.toMatchObject({ code: 'signed_out' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('another account in the session (switched in another tab)', () => {
  it('is an answer, not a reported failure, and asks the API nothing', async () => {
    mockAuthInfo.mockResolvedValue({ ...TOKEN, userId: 'usr_2' });
    await expect(fetchChannelAccess('usr_1')).rejects.toMatchObject({ reason: 'account-mismatch' });
    expect(mockAuthInfo).toHaveBeenLastCalledWith(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockReport).not.toHaveBeenCalled();
  });
});
