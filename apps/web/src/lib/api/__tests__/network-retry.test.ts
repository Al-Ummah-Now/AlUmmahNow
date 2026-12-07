/** @jest-environment node */
// #2201: "Network connection lost." on a subrequest is retried with backoff; a profile create that
// still gets no answer is reported to the Errors page, and the form gets null (shows "try again").
jest.mock('@/lib/runtime-config', () => ({ getApiUrl: () => 'https://api.example' }));
jest.mock('@/lib/api/server-auth', () => ({ getServerAuthContext: async () => ({ accessToken: 'tok', userId: 'u1' }) }));
jest.mock('@/lib/errors/server-report', () => ({ reportWebServerError: (...args: unknown[]) => mockReport(...args) }));
jest.mock('@/lib/logger-server', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
const mockReport = jest.fn(async (..._args: unknown[]) => 'ref');

import { apiRequest, NETWORK_RETRY_DELAYS_MS } from '../api-client';
import { createProfileAPI } from '../profiles';

const lost = () => new Error('Network connection lost.');
const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
  mockReport.mockClear();
});
const answers = (...steps: Array<Error | Response>) => {
  const fetchMock = jest.fn(async () => {
    const next = steps.shift();
    if (next instanceof Error) throw next;
    return next!;
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
};
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

describe('a lost connection', () => {
  it('is retried, and the second try answers', async () => {
    const fetchMock = answers(lost(), ok({ id: 'v1' }));
    expect(await apiRequest({ method: 'GET', url: 'https://api.example/api/videos/v1', functionName: 'test' })).toEqual({ id: 'v1' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('a POST is not retried unless the caller says it is idempotent', async () => {
    const fetchMock = answers(lost(), ok({}));
    expect(await apiRequest({ method: 'POST', url: 'https://api.example/api/x', functionName: 'test', body: {} })).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a timeout is not retried', async () => {
    const timeout = Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' });
    const fetchMock = answers(timeout, ok({}));
    expect(await apiRequest({ method: 'GET', url: 'https://api.example/api/x', functionName: 'test' })).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('profile create', () => {
  const form = { firstName: 'Amina', lastName: '', timezone: 'UTC' };

  it('survives one lost connection: the retry creates the profile', async () => {
    const fetchMock = answers(lost(), ok({ success: true, result: { profile: { id: 'u1' } } }));
    expect(await createProfileAPI(form as never)).toMatchObject({ success: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mockReport).not.toHaveBeenCalled();
  });

  it('every try lost: null for the form, and one Errors-page report', async () => {
    const fetchMock = answers(lost(), lost(), lost());
    expect(await createProfileAPI(form as never)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(NETWORK_RETRY_DELAYS_MS.length + 1);
    expect(mockReport).toHaveBeenCalledTimes(1);
    expect(mockReport).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ route: 'profile:create' }));
  });

  it('leaves out a placeholder avatar (a site path the API refuses as not uploaded)', async () => {
    const fetchMock = answers(ok({ success: true, result: { profile: { id: 'u1' } } }));
    const uploaded = 'https://images.example/avatars/u1.webp';
    await createProfileAPI({ ...form, avatarUrl: '/avatar.png', coverUrl: uploaded } as never);
    const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body).not.toHaveProperty('avatarUrl');
    expect(body.coverUrl).toBe(uploaded);
  });

  it('an API error answer is not reported as a lost connection', async () => {
    answers(new Response('{"error":"invalid_request"}', { status: 400 }));
    expect(await createProfileAPI(form as never)).toBeNull();
    expect(mockReport).not.toHaveBeenCalled();
  });
});
