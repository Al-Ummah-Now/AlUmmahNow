import { listLiveStreams } from '../livestreams';
import { apiRequestServer } from '../api-client';

jest.mock('../server-auth', () => ({ getServerAuthContext: jest.fn() }));
jest.mock('@/lib/logger-server', () => ({ logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() } }));
jest.mock('../api-client', () => ({ ...jest.requireActual('../api-client'), buildApiUrl: (p: string) => p, apiRequestServer: jest.fn(async () => ({ success: true })) }));

const asked = () => (apiRequestServer as jest.Mock).mock.calls.map(([r]) => r.url);
beforeEach(() => jest.clearAllMocks());

it('passes the API cursors on (they start with ks:)', async () => {
  await listLiveStreams({ cursor: 'ks:eyJhIjoxfQ==' });
  expect(new URL(asked()[0], 'https://x').searchParams.get('cursor')).toBe('ks:eyJhIjoxfQ==');
});

it('keeps the channel filter for any content id, and never lists every channel for a bad one', async () => {
  await listLiveStreams({ channelId: 'my_channel-1' });
  expect(asked()).toEqual(['/api/live-streams?channelId=my_channel-1']);
  await expect(listLiveStreams({ channelId: 'a/b?c' })).resolves.toBeNull();
  expect(asked()).toHaveLength(1);
});
