/**
 * Name and options of the session cookie (all signed-in accounts' tokens).
 *
 * Kept free of `next/headers` so the middleware (which writes the cookie when
 * it refreshes tokens) and SessionManager share exactly the same settings.
 */

import type { SessionData, UserSession } from './session-manager';
import { isSafeAccountKey } from './own-account';

export const SESSION_COOKIE_NAME = 'al_ummah_session';

/** 30 days in seconds. The refresh token inside lives longer; see token-refresh.ts. */
export const SESSION_MAX_AGE = 30 * 24 * 60 * 60;

/**
 * Whether the request's Host header names a local development host
 * (localhost, 127.0.0.1, [::1], any port).
 */
export function isLocalHost(host?: string | null): boolean {
  if (!host) return false;
  const name = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0];
  return ['localhost', '127.0.0.1', '[::1]'].includes(name.toLowerCase());
}

/**
 * `Secure` in production builds, except when the request came to a local host:
 * WebKit drops Secure cookies set over http://localhost (Chromium keeps them),
 * so the local E2E stack (a production build on localhost) lost the session in
 * WebKit (#1020). Deployed hosts are unchanged. Pass the request's Host header.
 */
export function sessionCookieOptions(host?: string | null) {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production' && !isLocalHost(host),
    sameSite: 'lax' as const,
    maxAge: SESSION_MAX_AGE,
    path: '/',
  };
}

/** Browsers drop a cookie whose `name=value` (value URL-encoded) is longer than this. */
export const BROWSER_COOKIE_LIMIT = 4096;

/**
 * Most encoded value bytes per chunk. Leaves room under BROWSER_COOKIE_LIMIT
 * for the name (`al_ummah_session.9=`) with margin.
 */
const CHUNK_VALUE_LIMIT = 3900;

/**
 * Chunks read back at most. 10 accounts (SessionManager's limit) take about 4;
 * the cap only bounds the loop over a hostile or stale cookie jar.
 */
const MAX_CHUNKS = 16;

/**
 * The session can be bigger than one cookie: each account holds a ~700
 * character access token and its channels, and the value is URL-encoded on
 * the wire (~1.3x for JSON), so two accounts came to ~4.4 KB and browsers
 * silently dropped the whole cookie. The value is therefore split across
 * `al_ummah_session`, `al_ummah_session.1`, `al_ummah_session.2`, ...
 * A session that fits stays in the one `al_ummah_session` cookie it always
 * used, so existing cookies and readers of a single account keep working.
 */
export function sessionChunkName(index: number): string {
  return index === 0 ? SESSION_COOKIE_NAME : `${SESSION_COOKIE_NAME}.${index}`;
}

/** True for the session cookie and its chunks. */
export function isSessionCookieName(name: string): boolean {
  return isAccountCookie(name) || name === SESSION_COOKIE_NAME || new RegExp(`^${SESSION_COOKIE_NAME}\\.[1-9]\\d*$`).test(name);
}

/** Splits a session value into chunk values whose URL-encoded size fits a cookie. */
export function splitSessionValue(value: string): string[] {
  const chunks: string[] = [];
  let current = '';
  let currentSize = 0;
  // By code point, so a surrogate pair (emoji in a display name) is never split
  for (const char of value) {
    const size = encodeURIComponent(char).length;
    if (currentSize + size > CHUNK_VALUE_LIMIT) {
      chunks.push(current);
      current = '';
      currentSize = 0;
    }
    current += char;
    currentSize += size;
  }
  chunks.push(current);
  return chunks;
}

interface CookieReader {
  get(name: string): { value: string } | undefined;
}

/** The whole session value: `al_ummah_session` followed by its chunks, in order. */
function readLegacySessionValue(cookies: CookieReader): string | undefined {
  const first = cookies.get(SESSION_COOKIE_NAME)?.value;
  if (!first) return undefined;
  let value = first;
  for (let i = 1; i < MAX_CHUNKS; i++) {
    const chunk = cookies.get(sessionChunkName(i))?.value;
    if (!chunk) break;
    value += chunk;
  }
  return value;
}

/** Names of the session cookies present now (to delete the ones a write no longer uses). */
export function presentSessionCookieNames(cookies: CookieJar): string[] {
  const names = cookies.getAll().map(c => c.name).filter(isAccountCookie);
  for (let i = 0; i < MAX_CHUNKS; i++) {
    if (cookies.get(sessionChunkName(i)) !== undefined) names.push(sessionChunkName(i));
  }
  return names;
}

type SessionCookieOptions = ReturnType<typeof sessionCookieOptions>;

/** A response's (or Server Action's) cookie store: cookies with attributes. */
interface CookieWriter {
  set(name: string, value: string, options: SessionCookieOptions): unknown;
  delete(name: string): unknown;
}

/** A request's cookie store (the middleware's forwarded request): bare cookies. */
interface BareCookieWriter {
  set(name: string, value: string): unknown;
  delete(name: string): unknown;
}

/**
 * Writes `value` as the session cookie and its chunks, and deletes chunks in
 * `present` that the new value no longer needs (a stale `.1` would otherwise
 * be appended to a shorter session and corrupt it). `options` false writes
 * bare cookies, for the middleware's forwarded request. Returns the names written.
 */
export function writeSessionValue(cookies: CookieWriter, value: string, present: string[], options: SessionCookieOptions): string[];
export function writeSessionValue(cookies: BareCookieWriter, value: string, present: string[], options: false): string[];
export function writeSessionValue(
  cookies: CookieWriter | BareCookieWriter,
  value: string,
  present: string[],
  options: SessionCookieOptions | false,
): string[] {
  const names = splitSessionValue(value).map((chunk, i) => {
    const name = sessionChunkName(i);
    if (options) (cookies as CookieWriter).set(name, chunk, options);
    else (cookies as BareCookieWriter).set(name, chunk);
    return name;
  });
  for (const name of present) {
    if (!names.includes(name)) cookies.delete(name);
  }
  return names;
}

/** Deletes the session cookie and every chunk in `present`. */
export function deleteSessionCookies(cookies: { delete(name: string): unknown }, present: string[]): void {
  for (const name of new Set([SESSION_COOKIE_NAME, ...present])) cookies.delete(name);
}

export const MAX_ACCOUNTS = 10;
export const MAX_SESSION_COOKIES = 12;
const DIRECTORY = 'al_ummah_session.grants';
const ACTIVE = 'al_ummah_session.active';
const PREFIX = 'al_ummah_session.account.';
const DATA_NAME = /^al_ummah_session\.account\.[a-zA-Z0-9_-]{1,64}(?:\.[1-9]\d?)?$/;
const isAccountCookie = (name: string) => name === ACTIVE || name === DIRECTORY || DATA_NAME.test(name);

export interface CookieJar {
  get(name: string): { value: string } | undefined;
  getAll(): { name: string; value: string }[];
}

type CookieChanges = Map<string, string | null>;
type BareWriter = { set(name: string, value: string): unknown; delete(name: string): unknown };
type Writer = {
  set(name: string, value: string, options?: ReturnType<typeof sessionCookieOptions>): unknown;
  delete(name: string): unknown;
};

export function applyCookieChanges(jar: BareWriter, changes: CookieChanges): void;
export function applyCookieChanges(jar: Writer, changes: CookieChanges, options: ReturnType<typeof sessionCookieOptions>): void;
export function applyCookieChanges(jar: Writer | BareWriter, changes: CookieChanges, options?: ReturnType<typeof sessionCookieOptions>) {
  for (const [name, value] of changes) {
    if (value === null) jar.delete(name);
    else if (options) (jar as Writer).set(name, value, options);
    else jar.set(name, value);
  }
}

// Only a sign-in creates a grant. A refresh updates the data addressed by
// that grant, never the grant itself. A late response for a retired grant can
// therefore neither recreate membership nor overwrite a later sign-in.
interface Directory { grants: Record<string, string> }

function directory(jar: Pick<CookieJar, 'get'>): Directory | undefined {
  const raw = jar.get(DIRECTORY)?.value;
  if (!raw) return undefined;
  const parsed = JSON.parse(raw) as Directory;
  if (!parsed || typeof parsed.grants !== 'object' || !parsed.grants ||
      Object.entries(parsed.grants).some(([id, key]) => !isSafeAccountKey(id) || !/^[a-zA-Z0-9_-]{1,64}$/.test(key))) {
    throw new SyntaxError('Invalid session directory');
  }
  return parsed;
}

function readAccount(jar: Pick<CookieJar, 'get'>, grant: string): string | undefined {
  const name = PREFIX + grant;
  let raw = jar.get(name)?.value;
  if (!raw) return undefined;
  for (let i = 1; i < MAX_SESSION_COOKIES; i++) {
    const chunk = jar.get(name + '.' + i)?.value;
    if (!chunk) break;
    raw += chunk;
  }
  return raw;
}

export function readSessionValue(jar: Pick<CookieJar, 'get'>): string | undefined {
  const index = directory(jar);
  if (!index) return readLegacySessionValue(jar);
  const accounts: Record<string, UserSession> = Object.create(null);
  let legacy: SessionData | undefined;
  for (const [id, grant] of Object.entries(index.grants)) {
    if (grant === 'legacy') {
      const raw = readLegacySessionValue(jar);
      if (raw) legacy ??= JSON.parse(raw) as SessionData;
      if (legacy && Object.hasOwn(legacy.accounts, id)) accounts[id] = legacy.accounts[id];
      continue;
    }
    const raw = readAccount(jar, grant);
    if (!raw) continue;
    const account = JSON.parse(raw) as UserSession;
    if (account?.userId === id) accounts[id] = account;
  }
  const activeUserId = jar.get(ACTIVE)?.value ?? '';
  return JSON.stringify({ activeUserId, activeChannelId: accounts[activeUserId]?.activeChannelId ?? null, accounts });
}

export function sessionCookieChanges(
  jar: CookieJar, data: SessionData, signedIn: Set<string> = new Set(), changeMembership = false,
): CookieChanges {
  const before = directory(jar);
  const legacyValue = readLegacySessionValue(jar);
  const legacy: SessionData | undefined = legacyValue ? JSON.parse(legacyValue) : undefined;
  // Keep each pre-upgrade account in its old cookie until its next sign-in.
  // A refresh already in flight during the upgrade writes that namespace only.
  const grants: Record<string, string> = Object.create(null);
  const desired = new Map<string, string>();
  const legacyAccounts: Record<string, UserSession> = Object.create(null);
  for (const [id, account] of Object.entries(data.accounts)) {
    if (!isSafeAccountKey(id)) throw new Error('Invalid user id');
    const oldGrant = before?.grants[id] ?? (!before && legacy && Object.hasOwn(legacy.accounts, id) ? 'legacy' : undefined);
    const grant = (!signedIn.has(id) && oldGrant) || crypto.randomUUID();
    grants[id] = grant;
    if (grant === 'legacy') legacyAccounts[id] = account;
    else splitSessionValue(JSON.stringify(account)).forEach((chunk, i) =>
      desired.set(PREFIX + grant + (i ? '.' + i : ''), chunk));
  }
  if (Object.keys(grants).length > MAX_ACCOUNTS) throw new Error('Too many accounts');
  const indexed = !!before || !legacy || signedIn.size > 0;
  if (Object.keys(legacyAccounts).length && legacy) {
    const activeUserId = indexed ? legacy.activeUserId : data.activeUserId;
    const value = JSON.stringify({
      ...legacy, activeUserId,
      activeChannelId: indexed ? legacyAccounts[activeUserId]?.activeChannelId ?? null : data.activeChannelId,
      accounts: legacyAccounts,
    });
    splitSessionValue(value).forEach((chunk, i) => desired.set(i ? SESSION_COOKIE_NAME + '.' + i : SESSION_COOKIE_NAME, chunk));
  }
  // A maintenance response may have observed an old, now-revoked login.
  // Delete its payload, but never publish its view of the browser's membership.
  if (before && !changeMembership && signedIn.size === 0) {
    desired.set(DIRECTORY, jar.get(DIRECTORY)!.value);
  } else if (indexed && Object.keys(grants).length) {
    desired.set(DIRECTORY, JSON.stringify({ grants }));
  }
  if (indexed && Object.keys(grants).length) desired.set(ACTIVE, data.activeUserId);
  if (desired.size > MAX_SESSION_COOKIES || Array.from(desired).some(([name, value]) =>
    name.length + 1 + encodeURIComponent(value).length > BROWSER_COOKIE_LIMIT)) {
    throw new Error('Session exceeds the cookie size limit');
  }
  const changes: CookieChanges = new Map();
  for (const [name, value] of desired) {
    if (jar.get(name)?.value !== value) changes.set(name, value);
  }
  for (const { name } of jar.getAll()) {
    if (!desired.has(name) && (name === SESSION_COOKIE_NAME || /^al_ummah_session\.\d+$/.test(name) || isAccountCookie(name))) {
      changes.set(name, null);
    }
  }
  return changes;
}
