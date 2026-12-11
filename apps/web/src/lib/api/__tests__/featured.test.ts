/** @jest-environment node */
import { getFeatured } from '../featured';
import { getServerAuthContext } from '../server-auth';

jest.mock('../server-auth', () => ({ getServerAuthContext: jest.fn() }));
jest.mock('@/lib/runtime-config', () => ({ getApiUrl: () => 'https://api.test' }));
jest.mock('@/lib/logger-server', () => ({ logger: { debug: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

const originalFetch = global.fetch;
afterEach(() => { global.fetch = originalFetch; });

it.each([
  ['channel', { userId: 'member', channelId: 'studio', accessToken: 'tok' }, 'studio', 'Bearer tok'],
  ['personal account', { userId: 'member', accessToken: 'tok' }, null, 'Bearer tok'],
  ['personal identity sent as user ID', { userId: 'member', channelId: 'member', accessToken: 'tok' }, null, 'Bearer tok'],
  ['guest', null, null, null],
] as const)('sends the active identity for a %s Featured read', async (_label, auth, channel, bearer) => {
  jest.mocked(getServerAuthContext).mockResolvedValue(auth);
  const fetchMock = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
    .mockResolvedValue(Response.json({ success: true, data: null }));
  global.fetch = fetchMock;

  await expect(getFeatured('home', 'en')).resolves.toMatchObject({ video: null });
  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe('https://api.test/api/discovery/featured?surface=home&language=en');
  const headers = new Headers(init?.headers);
  expect(headers.get('channelId')).toBe(channel);
  expect(headers.get('Authorization')).toBe(bearer);
});
