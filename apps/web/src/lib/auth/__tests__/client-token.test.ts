/**
 * Tests for client-side auth token utilities.
 * Tokens come from the same-origin /api/auth/token endpoint (cookies are httpOnly).
 */

import {
  fetchClientAuthToken,
  fetchUploadAuthorization,
  getClientAuthToken,
  getClientAuthHeaders,
  clearClientAuthToken,
  fetchRealtimeToken,
  RealtimeTicketUnavailableError,
} from '../client-token';

const mockFetch = (status: number, body: unknown) =>
  jest.fn().mockResolvedValue({ ok: status >= 200 && status < 300, status, json: async () => body });

describe('client-token', () => {
  const originalFetch = global.fetch;

  beforeEach(() => clearClientAuthToken());
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('returns the token from /api/auth/token and caches it', async () => {
    const f = mockFetch(200, { accessToken: 'tok', channelId: 'ch1' });
    global.fetch = f as unknown as typeof fetch;

    expect(await fetchClientAuthToken()).toBe('tok');
    expect(await fetchClientAuthToken()).toBe('tok');
    expect(f).toHaveBeenCalledTimes(1);
    expect(f).toHaveBeenCalledWith('/api/auth/token', expect.objectContaining({ credentials: 'same-origin' }));
    expect(getClientAuthToken()).toBe('tok');
  });

  it('an upload can tell signed out from "could not be asked"', async () => {
    global.fetch = mockFetch(200, { accessToken: null, channelId: null }) as unknown as typeof fetch;
    expect(await fetchUploadAuthorization()).toBeNull();
    clearClientAuthToken();
    global.fetch = jest.fn().mockRejectedValue(new TypeError('offline')) as unknown as typeof fetch;
    await expect(fetchUploadAuthorization()).rejects.toThrow();
    clearClientAuthToken();
    global.fetch = mockFetch(503, {}) as unknown as typeof fetch;
    await expect(fetchUploadAuthorization()).rejects.toThrow();
    // A failed read is not kept: the next one asks again
    global.fetch = mockFetch(200, { accessToken: 'tok', channelId: 'ch1' }) as unknown as typeof fetch;
    expect(await fetchUploadAuthorization()).toBe('Bearer tok');
  });

  it('fetches a separate realtime ticket for concurrent socket authentications', async () => {
    const f = jest.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ ticket: 'wst_one' }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ ticket: 'wst_two' }) });
    global.fetch = f as unknown as typeof fetch;

    expect(await Promise.all([fetchRealtimeToken(), fetchRealtimeToken()])).toEqual(['wst_one', 'wst_two']);
    expect(f.mock.calls).toEqual(Array(2).fill(['/api/realtime/token', { credentials: 'same-origin', cache: 'no-store' }]));
  });

  it('refuses a raw access token; null when signed out or refused', async () => {
    global.fetch = jest.fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ ticket: 'header.payload.signature' }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ ticket: null }) })
      .mockResolvedValueOnce({ ok: false, status: 403, json: async () => ({ error: 'forbidden' }) });

    expect(await fetchRealtimeToken()).toBeNull();
    expect(await fetchRealtimeToken()).toBeNull();
    expect(await fetchRealtimeToken()).toBeNull();
  });

  it('says when a ticket may work a little later (network failure, 503 with Retry-After)', async () => {
    const retryAfter = { get: (name: string) => (name === 'retry-after' ? '5' : null) };
    global.fetch = jest.fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({ ok: false, status: 503, headers: retryAfter, json: async () => ({}) });

    const offline = await fetchRealtimeToken().catch((error: unknown) => error);
    expect(offline).toBeInstanceOf(RealtimeTicketUnavailableError);
    expect(offline).toMatchObject({ retryAfterMs: null });
    await expect(fetchRealtimeToken()).rejects.toMatchObject({ name: 'RealtimeTicketUnavailableError', retryAfterMs: 5000 });
  });

  it('does not reuse a cached token that is about to expire', async () => {
    const f = jest.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ accessToken: 'old', channelId: null, expiresAt: Date.now() + 30_000 }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ accessToken: 'new', channelId: null, expiresAt: Date.now() + 15 * 60_000 }) });
    global.fetch = f as unknown as typeof fetch;

    expect(await fetchClientAuthToken()).toBe('old');
    expect(await fetchClientAuthToken()).toBe('new');
    expect(await fetchClientAuthToken()).toBe('new');
    expect(f).toHaveBeenCalledTimes(2);
  });

  it('after a clear (account switch) reads the new account\'s token, even when a read was running', async () => {
    let releaseOld!: (value: unknown) => void;
    const f = jest.fn()
      .mockReturnValueOnce(new Promise((resolve) => (releaseOld = resolve)))
      .mockResolvedValueOnce({ ok: true, json: async () => ({ accessToken: 'second-account', channelId: null }) });
    global.fetch = f as unknown as typeof fetch;

    const before = fetchClientAuthToken();
    clearClientAuthToken();
    const after = fetchClientAuthToken();
    releaseOld({ ok: true, json: async () => ({ accessToken: 'first-account', channelId: null }) });

    expect(await before).toBe('first-account');
    expect(await after).toBe('second-account');
    // The read from before the switch did not overwrite the cache
    expect(await fetchClientAuthToken()).toBe('second-account');
    expect(f).toHaveBeenCalledTimes(2);
  });

  it('returns null when not authenticated', async () => {
    global.fetch = mockFetch(401, { accessToken: null }) as unknown as typeof fetch;
    expect(await fetchClientAuthToken()).toBeNull();
  });

  it('returns null when the request fails', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('network')) as unknown as typeof fetch;
    expect(await fetchClientAuthToken()).toBeNull();
  });

  it('builds Authorization and channelId headers', async () => {
    global.fetch = mockFetch(200, { accessToken: 'tok', channelId: 'ch1' }) as unknown as typeof fetch;
    expect(await getClientAuthHeaders()).toEqual({ Authorization: 'Bearer tok', channelId: 'ch1' });
  });

  it('returns no headers when anonymous', async () => {
    global.fetch = mockFetch(401, { accessToken: null, channelId: null }) as unknown as typeof fetch;
    expect(await getClientAuthHeaders()).toEqual({});
  });
});
