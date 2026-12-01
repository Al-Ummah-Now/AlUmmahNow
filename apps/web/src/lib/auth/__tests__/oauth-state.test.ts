import { diagnoseMissingAttempt, isRestartState, newStateNonce, oauthAttemptCookie, pkceVerifierFor, readOAuthAttempt, stateMatches, withState } from '../oauth-state';

describe('oauth state', () => {
  it('nonces are long, URL-safe and unique', () => {
    const n = newStateNonce();
    expect(n).toMatch(/^[a-f0-9]{64}$/);
    expect(newStateNonce()).not.toBe(n);
  });
  it('matches only the exact cookie value', () => {
    const n = newStateNonce();
    expect(stateMatches(n, n)).toBe(true);
    expect(stateMatches(n, `${n}0`)).toBe(false);
    expect(stateMatches(n, n.replace(/.$/, n.endsWith('0') ? '1' : '0'))).toBe(false);
    expect(stateMatches(null, n)).toBe(false);
    expect(stateMatches(n, undefined)).toBe(false);
    expect(stateMatches('short', 'short')).toBe(false);
  });
  it('replaces the state of the authorize URL', () => {
    const url = new URL(withState('https://auth.example/authorize?client_id=c&state=old&redirect_uri=x', 'n'.repeat(32)));
    expect(url.searchParams.get('state')).toBe('n'.repeat(32));
    expect(url.searchParams.get('client_id')).toBe('c');
  });
  it('cookie: httpOnly, SameSite=Lax, scoped to the callbacks; an hour for a sign-in, 10 minutes for a silent one (#2200)', () => {
    expect(oauthAttemptCookie(newStateNonce(), { callback: 'sign-in', locale: 'en' }, true).options).toEqual({ httpOnly: true, secure: true, sameSite: 'lax', path: '/api/callback', maxAge: 3600 });
    expect(oauthAttemptCookie(newStateNonce(), { callback: 'sign-in', locale: 'en', silent: true }, true).options.maxAge).toBe(600);
  });
  it('the cookie records when the attempt started', () => {
    const cookie = oauthAttemptCookie(newStateNonce(), { callback: 'sign-in', locale: 'en' }, true, Date.parse('2026-12-01T00:00:00Z'));
    expect(JSON.parse(cookie.value).at).toBe(Date.parse('2026-12-01T00:00:00Z') / 1000);
  });
  it('a restarted attempt has a marked nonce, never produced otherwise', () => {
    const restart = newStateNonce(true);
    expect(restart).toMatch(/^r[a-f0-9]{63}$/);
    expect(isRestartState(restart)).toBe(true);
    expect(isRestartState(newStateNonce())).toBe(false);
    expect(isRestartState('r-short')).toBe(false);
  });
});

describe('PKCE verifier cookie', () => {
  const nonce = 'a'.repeat(64);
  it('returns the verifier only for the state it was bound to', () => {
    const cookie = `${nonce}.verifier-1`;
    expect(pkceVerifierFor(nonce, cookie)).toBe('verifier-1');
    expect(pkceVerifierFor('b'.repeat(64), cookie)).toBeUndefined();
    expect(pkceVerifierFor(nonce, undefined)).toBeUndefined();
    expect(pkceVerifierFor(null, cookie)).toBeUndefined();
    expect(pkceVerifierFor(nonce, 'no-dot')).toBeUndefined();
  });
});

it('keeps an add-account attempt scoped to the add-account callback', () => {
  const state = newStateNonce();
  const cookie = oauthAttemptCookie(state, { callback: 'add-account', locale: 'ar', verifier: 'verifier-1' }, true);
  const cookies = { get: (name: string) => name === cookie.name ? cookie : undefined };
  expect(readOAuthAttempt(cookies, state, 'sign-in')).toBeNull();
  expect(readOAuthAttempt(cookies, state, 'add-account')).toMatchObject({
    verifier: 'verifier-1',
    clear: [{ name: cookie.name, path: '/api/callback' }],
  });
});

describe('why a callback found no attempt (#2200)', () => {
  const state = 'a'.repeat(64);
  const jar = (entries: Record<string, string>) => ({
    get: (name: string) => (name in entries ? { value: entries[name] } : undefined),
    getAll: () => Object.keys(entries).map((name) => ({ name })),
  });
  it.each([
    ['no_state', null, {}],
    ['malformed_state', 'x', {}],
    ['no_attempt', state, { other: '1' }],
    ['other_attempts_only', state, { [`auth_attempt_${'b'.repeat(64)}`]: '{}' }],
    ['other_attempts_only', state, { auth_state: 'b'.repeat(64) }],
    ['attempt_unreadable', state, { [`auth_attempt_${state}`]: 'not json' }],
    ['restart_cookie_lost', `r${'a'.repeat(63)}`, { [`auth_attempt_${'b'.repeat(64)}`]: '{}' }],
  ] as const)('%s', (reason, s, cookies) => {
    expect(diagnoseMissingAttempt(jar(cookies), s).reason).toBe(reason);
  });
  it('counts attempt cookies without reading them', () => {
    expect(diagnoseMissingAttempt(jar({ [`auth_attempt_${'b'.repeat(64)}`]: '{}', [`auth_attempt_${'c'.repeat(64)}`]: '{}', x: '1' }), state))
      .toEqual({ reason: 'other_attempts_only', attemptCookies: 2, legacyStateCookie: false });
  });
});
