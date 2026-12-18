/** @jest-environment node */
/**
 * #277: within one server request, every own-profile read (getProfileCurrent, getProfileById(self))
 * is one GET /api/profile; a different user or session never shares it.
 *
 * React's `cache` only memoizes inside a React server request, so here it is one request scope:
 * a memo keyed on the arguments, reset between tests (a new request).
 */
let requestScope = new Map<string, unknown>();
jest.mock('react', () => ({
  ...jest.requireActual('react'),
  cache: <A extends unknown[], R>(fn: (...args: A) => R) => (...args: A): R => {
    const key = JSON.stringify([fn.toString(), args]);
    if (!requestScope.has(key)) requestScope.set(key, fn(...args));
    return requestScope.get(key) as R;
  },
}));

const apiRequestServer = jest.fn(async (_options: { url: string }) => ({ id: auth.userId, email: 'x@test.local', firstName: 'A', lastName: '' }));
jest.mock('../api-client', () => ({ apiRequestServer: (options: never) => apiRequestServer(options), buildApiUrl: (path: string) => path }));
let auth = { userId: 'u1', accessToken: 'token-u1' };
jest.mock('../server-auth', () => ({ getServerAuthContext: async () => auth }));

import { getProfileById, getProfileCurrent } from '../profiles';

beforeEach(() => {
  requestScope = new Map();
  apiRequestServer.mockClear();
  auth = { userId: 'u1', accessToken: 'token-u1' };
});

it('layout + page + components asking in one request make one read', async () => {
  const answers = await Promise.all([getProfileCurrent(), getProfileById('u1'), getProfileCurrent(), getProfileById('u1')]);
  expect(apiRequestServer).toHaveBeenCalledTimes(1);
  expect(apiRequestServer.mock.calls[0][0].url).toBe('/api/profile');
  expect(answers.every((p) => p?.id === 'u1')).toBe(true);
});

it('another user, or another session of the same user, reads again', async () => {
  await getProfileCurrent();
  auth = { userId: 'u2', accessToken: 'token-u2' };
  expect((await getProfileCurrent())?.id).toBe('u2');
  auth = { userId: 'u2', accessToken: 'token-u2-refreshed' };
  await getProfileCurrent();
  expect(apiRequestServer).toHaveBeenCalledTimes(3);
});

it('a new request reads again (nothing is kept between requests)', async () => {
  await getProfileCurrent();
  requestScope = new Map();
  await getProfileCurrent();
  expect(apiRequestServer).toHaveBeenCalledTimes(2);
});

it("another user's public profile is not the own-profile read", async () => {
  await getProfileCurrent();
  await getProfileById('someone-else');
  expect(apiRequestServer.mock.calls.map(([o]) => o.url)).toEqual(['/api/profile', '/api/profiles/someone-else']);
});
