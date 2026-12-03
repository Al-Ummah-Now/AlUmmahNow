/**
 * @jest-environment node
 *
 * The TOKEN_REVOCATIONS binding: absent on purpose (local dev, tests) means
 * nothing to check (live); a Cloudflare context that cannot be read in
 * production means the revocation list is unavailable (unknown), never live.
 */
jest.mock('@/lib/logger-server', () => ({ logger: { warn: jest.fn(), info: jest.fn(), debug: jest.fn(), error: jest.fn() } }));

const getCloudflareContext = jest.fn();
jest.mock('@opennextjs/cloudflare', () => ({ getCloudflareContext: (...args: unknown[]) => getCloudflareContext(...args) }));

import { clearRevocationCache, webTokenRevocationStatus } from '../token-revocation';

const token = `${Buffer.from('{"alg":"ES256"}').toString('base64url')}.${Buffer.from(JSON.stringify({ mode: 'access', properties: { id: 'u1' }, sid: 'sid_bind', iat: 1, exp: 4_000_000_000 })).toString('base64url')}.sig`;
const env = process.env as Record<string, string | undefined>;
const originalEnv = env.NODE_ENV;

beforeEach(() => {
  clearRevocationCache();
  getCloudflareContext.mockReset();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  env.NODE_ENV = originalEnv;
  jest.restoreAllMocks();
});

describe('revocation binding lookup', () => {
  it('is unknown when the Cloudflare context cannot be read in production', async () => {
    env.NODE_ENV = 'production';
    getCloudflareContext.mockImplementation(() => { throw new Error('no context'); });
    expect(await webTokenRevocationStatus(token, 'u1')).toBe('unknown');
  });

  it('is unknown when the context promise rejects in production', async () => {
    env.NODE_ENV = 'production';
    getCloudflareContext.mockRejectedValue(new Error('no context'));
    expect(await webTokenRevocationStatus(token, 'u1')).toBe('unknown');
  });

  it('is live when the context has no binding (intentionally absent)', async () => {
    env.NODE_ENV = 'production';
    getCloudflareContext.mockResolvedValue({ env: {} });
    expect(await webTokenRevocationStatus(token, 'u1')).toBe('live');
  });

  it('is live outside production when there is no Cloudflare context (local dev, tests)', async () => {
    env.NODE_ENV = 'development';
    getCloudflareContext.mockImplementation(() => { throw new Error('no context'); });
    expect(await webTokenRevocationStatus(token, 'u1')).toBe('live');
  });

  it('reads the binding when it is there', async () => {
    env.NODE_ENV = 'production';
    const get = jest.fn(async (key: string) => (key === 's:sid_bind' ? { v: 1, before: 2, reason: 'single_sign_out' } : null));
    getCloudflareContext.mockResolvedValue({ env: { TOKEN_REVOCATIONS: { get, put: jest.fn() } } });
    expect(await webTokenRevocationStatus(token, 'u1')).toBe('revoked');
  });
});
