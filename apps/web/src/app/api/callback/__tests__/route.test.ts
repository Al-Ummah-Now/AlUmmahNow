/**
 * The OAuth callback must never answer with raw JSON: an Error serializes to
 * {} and users saw an empty JSON viewer after a failed password reset
 * (?error=server_error&error_description=Incorrect+email+or+password).
 */
import type { NextRequest } from 'next/server';
import { oauthAttemptCookie } from '@/lib/auth/oauth-state';

const exchange = jest.fn();
const deleteCookie = jest.fn();
jest.mock('next/headers', () => ({ cookies: async () => ({ delete: deleteCookie }) }));

// jsdom has no fetch Response for NextResponse; record what the route returns
jest.mock('next/server', () => ({
  NextResponse: {
    redirect: (url: string) => ({ kind: 'redirect', url }),
    json: (body: unknown, init?: { status?: number }) => ({ kind: 'json', body, status: init?.status ?? 200 }),
  },
}));
jest.mock('@/lib/actions', () => ({ getClient: async () => ({ exchange }) }));
jest.mock('@/lib/auth', () => ({ setTokens: jest.fn() }));
jest.mock('@/lib/profile-helpers', () => ({ getProfileCreationPath: (l: string) => `/${l}/profile/create` }));
const addAccount = jest.fn();
jest.mock('@/lib/auth/session-manager', () => ({ SessionManager: { addAccount: (...a: unknown[]) => addAccount(...a) } }));
const checkProfileExists = jest.fn();
jest.mock('@/lib/api/profiles-client', () => ({ checkProfileExists: (...a: unknown[]) => checkProfileExists(...a) }));
jest.mock('@/lib/logger-server', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import { GET } from '../route';

function request(url: string, cookies: Record<string, string> = {}): NextRequest {
  return {
    url,
    cookies: { get: (name: string) => (name in cookies ? { value: cookies[name] } : undefined) },
  } as unknown as NextRequest;
}

const NONCE = 'f'.repeat(64);

function attempt(overrides: Partial<Parameters<typeof oauthAttemptCookie>[1]> = {}) {
  const cookie = oauthAttemptCookie(NONCE, { callback: 'sign-in', locale: 'en', ...overrides }, true);
  return { [cookie.name]: cookie.value };
}

const BOUND = attempt();

describe('GET /api/callback', () => {
  beforeEach(() => {
    exchange.mockReset();
    deleteCookie.mockReset();
    addAccount.mockReset();
    checkProfileExists.mockReset();
  });

  it('sends an auth server error to the localized error page without exchanging', async () => {
    const res = await GET(
      request('https://videos.example/api/callback?locale=en&error=server_error&error_description=Incorrect+email+or+password'),
    );
    expect(res).toEqual({ kind: 'redirect', url: 'https://videos.example/en/auth/error' });
    expect(exchange).not.toHaveBeenCalled();
  });

  it('uses the attempt locale when the callback has no locale (Arabic)', async () => {
    const res = await GET(request(`https://videos.example/api/callback?error=access_denied&state=${NONCE}`, attempt({ locale: 'ar' })));
    expect(res).toEqual({ kind: 'redirect', url: 'https://videos.example/ar/auth/error' });
  });

  it('keeps the Arabic locale from the query', async () => {
    const res = await GET(request('https://videos.example/api/callback?locale=ar&error=access_denied'));
    expect(res).toEqual({ kind: 'redirect', url: 'https://videos.example/ar/auth/error' });
  });

  it('treats a callback without a code as an error', async () => {
    const res = await GET(request('https://videos.example/api/callback?locale=en'));
    expect(res).toEqual({ kind: 'redirect', url: 'https://videos.example/en/auth/error' });
    expect(exchange).not.toHaveBeenCalled();
  });

  it('redirects to the error page (not {} JSON) when the code exchange fails', async () => {
    exchange.mockResolvedValue({ err: new Error('invalid_grant') });
    const res = await GET(request(`https://videos.example/api/callback?code=abc&locale=en&state=${NONCE}`, BOUND));
    expect(res).toEqual({ kind: 'redirect', url: 'https://videos.example/en/auth/error' });
    // An authorize from an older build carried ?locale= in redirect_uri (#209)
    expect(exchange).toHaveBeenCalledWith('abc', 'https://videos.example/api/callback?locale=en', undefined);
  });

  it('exchanges with the exact redirect_uri used at authorize (bare callback; locale is in a cookie)', async () => {
    exchange.mockResolvedValue({ err: new Error('invalid_grant') });
    await GET(request(`https://videos.example/api/callback?code=abc&state=${NONCE}`, attempt({ locale: 'ar' })));
    expect(exchange).toHaveBeenCalledWith('abc', 'https://videos.example/api/callback', undefined);
  });

  describe('silent sign-in (prompt=none from the client probe or an account switch)', () => {
    it('login_required goes back to the page, anonymous, without an error page', async () => {
      const res = await GET(
        request(`https://videos.example/api/callback?error=login_required&state=${NONCE}`, attempt({ silent: true, returnPath: '/en/video/abc?t=10' })),
      );
      expect(res).toEqual({ kind: 'redirect', url: 'https://videos.example/en/video/abc?t=10' });
      expect(exchange).not.toHaveBeenCalled();
    });

    it('any other error of a silent attempt goes back too (locale home without a return path)', async () => {
      const res = await GET(request(`https://videos.example/api/callback?error=server_error&state=${NONCE}`, attempt({ locale: 'ar', silent: true })));
      expect(res).toEqual({ kind: 'redirect', url: 'https://videos.example/ar' });
    });

    it('a failed code exchange of a silent attempt goes back to the page too', async () => {
      exchange.mockResolvedValue({ err: new Error('invalid_grant') });
      const res = await GET(
        request(`https://videos.example/api/callback?code=abc&state=${NONCE}`, attempt({ silent: true, returnPath: '/en/explore' })),
      );
      expect(exchange).toHaveBeenCalled();
      expect(res).toEqual({ kind: 'redirect', url: 'https://videos.example/en/explore' });
    });

    it('never follows an unsafe return path', async () => {
      const res = await GET(
        request(`https://videos.example/api/callback?error=login_required&state=${NONCE}`, attempt({ silent: true, returnPath: '//evil.example/x' })),
      );
      expect(res).toEqual({ kind: 'redirect', url: 'https://videos.example/en' });
    });
  });

  describe('OAuth state bound to this browser (login CSRF)', () => {
    const forged: Array<[string, string, Record<string, string>]> = [
      ['no state', 'https://videos.example/api/callback?code=attacker', BOUND],
      ['no state cookie', `https://videos.example/api/callback?code=attacker&state=${NONCE}`, {}],
      ['mismatched state', `https://videos.example/api/callback?code=attacker&state=${'e'.repeat(64)}`, BOUND],
      ['malformed state', 'https://videos.example/api/callback?code=attacker&state=x', BOUND],
    ];
    for (const [name, url, cookies] of forged) {
      it(`refuses a callback with ${name}: no code exchange, no session written`, async () => {
        exchange.mockResolvedValue({ err: false, tokens: { access: 'a.b.c', refresh: 'r' } });
        const res = await GET(request(url, cookies));
        expect(res).toEqual({ kind: 'redirect', url: 'https://videos.example/en/auth/error' });
        expect(exchange).not.toHaveBeenCalled();
        expect(addAccount).not.toHaveBeenCalled();
        expect(deleteCookie).not.toHaveBeenCalled();
      });
    }

    it('a mismatched state leaves the active attempt cookies alone', async () => {
      const res = await GET(
        request('https://videos.example/api/callback?code=attacker&state=zzzzzzzzzzzzzzzzzzzz', attempt({ silent: true, returnPath: '/en/explore' })),
      );
      expect(res).toEqual({ kind: 'redirect', url: 'https://videos.example/en/auth/error' });
      expect(exchange).not.toHaveBeenCalled();
      expect(deleteCookie).not.toHaveBeenCalled();
    });

    it('supports PKCE for an attempt started before the cookie migration', async () => {
      exchange.mockResolvedValue({ err: new Error('invalid_grant') });
      await GET(request(`https://videos.example/api/callback?code=abc&state=${NONCE}`, { auth_state: NONCE, auth_pkce: `${NONCE}.ver-1` }));
      expect(exchange).toHaveBeenLastCalledWith('abc', 'https://videos.example/api/callback', 'ver-1');
      await GET(request(`https://videos.example/api/callback?code=abc&state=${NONCE}`, { auth_state: NONCE, auth_pkce: `${'e'.repeat(64)}.ver-x` }));
      expect(exchange).toHaveBeenLastCalledWith('abc', 'https://videos.example/api/callback', undefined);
    });

    it('a matching state proceeds to the code exchange', async () => {
      exchange.mockResolvedValue({ err: new Error('invalid_grant') });
      await GET(request(`https://videos.example/api/callback?code=abc&state=${NONCE}`, BOUND));
      expect(exchange).toHaveBeenCalledWith('abc', 'https://videos.example/api/callback', undefined);
    });
  });

  describe('new-user profile creation preserves deep links (#721)', () => {
    const tokenFor = (id: string, email: string) => {
      const payload = Buffer.from(JSON.stringify({ type: 'user', properties: { id, email } })).toString('base64');
      return `hdr.${payload}.sig`;
    };

    it('carries a validated same-origin returnPath to /<locale>/profile/create?return=...', async () => {
      exchange.mockResolvedValue({ err: false, tokens: { access: tokenFor('u1', 'u1@example.com'), refresh: 'r1', expiresIn: 900 } });
      checkProfileExists.mockResolvedValue(false);

      const res = await GET(
        request(`https://videos.example/api/callback?code=abc&state=${NONCE}`, attempt({ locale: 'en', returnPath: '/en/video/v1?t=30' })),
      );
      expect(res).toEqual({ kind: 'redirect', url: 'https://videos.example/en/profile/create?return=%2Fen%2Fvideo%2Fv1%3Ft%3D30' });
    });

    it('carries an Arabic deep link to /ar/profile/create?return=...', async () => {
      exchange.mockResolvedValue({ err: false, tokens: { access: tokenFor('u2', 'u2@example.com'), refresh: 'r2', expiresIn: 900 } });
      checkProfileExists.mockResolvedValue(false);

      const res = await GET(
        request(`https://videos.example/api/callback?code=abc&state=${NONCE}`, attempt({ locale: 'ar', returnPath: '/ar/library/watch-later' })),
      );
      expect(res).toEqual({ kind: 'redirect', url: 'https://videos.example/ar/profile/create?return=%2Far%2Flibrary%2Fwatch-later' });
    });

    it('drops hostile or home returnPath when redirecting to profile creation', async () => {
      exchange.mockResolvedValue({ err: false, tokens: { access: tokenFor('u3', 'u3@example.com'), refresh: 'r3', expiresIn: 900 } });
      checkProfileExists.mockResolvedValue(false);

      const hostile = await GET(
        request(`https://videos.example/api/callback?code=abc&state=${NONCE}`, attempt({ locale: 'en', returnPath: '//evil.example/pwn' })),
      );
      expect(hostile).toEqual({ kind: 'redirect', url: 'https://videos.example/en/profile/create' });

      const home = await GET(
        request(`https://videos.example/api/callback?code=abc&state=${NONCE}`, attempt({ locale: 'en', returnPath: '/en' })),
      );
      expect(home).toEqual({ kind: 'redirect', url: 'https://videos.example/en/profile/create' });
    });

    it('sends a user who already has a profile (e.g. invited creator) directly to the deep link', async () => {
      exchange.mockResolvedValue({ err: false, tokens: { access: tokenFor('u4', 'u4@example.com'), refresh: 'r4', expiresIn: 900 } });
      checkProfileExists.mockResolvedValue(true);

      const res = await GET(
        request(`https://videos.example/api/callback?code=abc&state=${NONCE}`, attempt({ locale: 'en', returnPath: '/en/studio' })),
      );
      expect(res).toEqual({ kind: 'redirect', url: 'https://videos.example/en/studio' });
    });
  });
});
