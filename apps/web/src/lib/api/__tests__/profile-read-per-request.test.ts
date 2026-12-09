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

const apiRequestServer = jest.fn(async (_options: { url: string; method?: string }) => ({ id: auth.userId, email: 'x@test.local', firstName: 'A', lastName: '' }));
const apiRequestServerResult = jest.fn(async (_options: { url: string; method?: string }) => ({ data: { success: true, result: { profile: { id: auth.userId, email: 'x@test.local', firstName: 'A', lastName: '' } } }, status: 200 }));
jest.mock('../api-client', () => ({
  apiRequestServer: (options: never) => apiRequestServer(options),
  apiRequestServerResult: (options: never) => apiRequestServerResult(options),
  buildApiUrl: (path: string) => path,
}));
let auth = { userId: 'u1', accessToken: 'token-u1' };
jest.mock('../server-auth', () => ({ getServerAuthContext: async () => auth }));

import { createProfileAPI, deleteProfileAPI, getProfileById, getProfileCurrent, invalidateOwnProfileCache, updateProfileAPI } from '../profiles';
import { clearServerProfileCache, SERVER_PROFILE_TTL_MS } from '../server-profile-cache';

beforeEach(() => {
  requestScope = new Map();
  clearServerProfileCache();
  apiRequestServer.mockClear();
  apiRequestServerResult.mockClear();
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

it('a new request within the TTL reuses the signed-in user copy, then reads again after TTL expiry', async () => {
  const realNow = Date.now;
  let clock = 10_000;
  Date.now = () => clock;
  try {
    await getProfileCurrent();
    requestScope = new Map();
    clock += SERVER_PROFILE_TTL_MS - 1;
    expect((await getProfileCurrent())?.id).toBe('u1');
    expect(apiRequestServer).toHaveBeenCalledTimes(1);

    requestScope = new Map();
    clock += 1;
    await getProfileCurrent();
    expect(apiRequestServer).toHaveBeenCalledTimes(2);
  } finally {
    Date.now = realNow;
  }
});

it('profile edits, create, delete and direct-upload invalidation drop the cached copy immediately', async () => {
  await getProfileCurrent();
  expect(apiRequestServer).toHaveBeenCalledTimes(1);

  await updateProfileAPI({ firstName: 'Updated' });
  requestScope = new Map();
  await getProfileCurrent();
  expect(apiRequestServer).toHaveBeenCalledTimes(3); // GET + PUT + GET

  await invalidateOwnProfileCache();
  requestScope = new Map();
  await getProfileCurrent();
  expect(apiRequestServer).toHaveBeenCalledTimes(4);

  await createProfileAPI({ firstName: 'Created', lastName: 'User' });
  requestScope = new Map();
  await getProfileCurrent();
  expect(apiRequestServer).toHaveBeenCalledTimes(5);

  await deleteProfileAPI();
  requestScope = new Map();
  await getProfileCurrent();
  expect(apiRequestServer).toHaveBeenCalledTimes(7); // + DELETE + GET
});

it("another user's public profile is not the own-profile read", async () => {
  await getProfileCurrent();
  await getProfileById('someone-else');
  expect(apiRequestServer.mock.calls.map(([o]) => o.url)).toEqual(['/api/profile', '/api/profiles/someone-else']);
});
