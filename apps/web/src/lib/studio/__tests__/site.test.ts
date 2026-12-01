/** @jest-environment node */
// #2202: a channel without a scholar site answers 404 site_not_found on every Studio page; that is
// an answer (null), not an error line.
jest.mock('@/lib/runtime-config', () => ({ getApiUrl: () => 'https://api.example' }));
jest.mock('@/lib/api/server-auth', () => ({ getServerAuthContext: async () => ({ accessToken: 'tok', userId: 'u1' }) }));
jest.mock('@/lib/api/logger', () => new Proxy({}, { get: (_t, name) => (name === '__esModule' ? true : name === 'logApiError' ? mockError : jest.fn()) }));
jest.mock('react', () => ({ ...jest.requireActual('react'), cache: <T,>(fn: T) => fn }));
const mockError = jest.fn();

import { getStudioSite } from '../site';

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
  mockError.mockClear();
});
const answer = (status: number, body: string) => {
  global.fetch = jest.fn(async () => new Response(body, { status })) as unknown as typeof fetch;
};

describe('getStudioSite', () => {
  it('a channel with no site (404 site_not_found) is null and logs no error', async () => {
    answer(404, '{"error":"site_not_found"}');
    expect(await getStudioSite('ch1')).toBeNull();
    expect(mockError).not.toHaveBeenCalled();
  });

  it('a real failure is still logged as an error', async () => {
    answer(500, '{"error":"boom"}');
    expect(await getStudioSite('ch2')).toBeNull();
    expect(mockError).toHaveBeenCalledTimes(1);
  });
});
