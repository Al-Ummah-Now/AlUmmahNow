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
 * 400 days in seconds (the browser max-age cap) for grant pointer and metadata
 * cookies. Refreshes renew only the 30-day credential cookie (`account.<grant>`),
 * never the grant pointer or metadata, so a late refresh cannot revive a
 * signed-out grant or overwrite a profile/channel update. Inactive accounts
 * still expire at 30 days when their credential cookie expires, while
 * continuously active users retain their grant, profile, channel and selection.
 */
export const GRANT_MAX_AGE = 400 * 24 * 60 * 60;

/**
 * 31 days in seconds (strictly longer than any 30-day legacy aggregate cookie)
 * for the tombstone set when signing out of a legacy aggregate cookie, blocking
 * any in-flight pre-migration refresh from restoring that session even after
 * minutes or days.
 */
export const LEGACY_RETIRED_MAX_AGE = SESSION_MAX_AGE + 24 * 60 * 60;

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

export function legacyRetiredCookieOptions(host?: string | null) {
  return {
    ...sessionCookieOptions(host),
    maxAge: LEGACY_RETIRED_MAX_AGE,
  };
}

/** Browsers drop a cookie whose `name=value` (value URL-encoded) is longer than this. */
export const BROWSER_COOKIE_LIMIT = 4096;

/**
 * Most encoded value bytes per chunk. Leaves room under BROWSER_COOKIE_LIMIT
 * for the name (`al_ummah_session.account.<uuid>.9=`) with margin.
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

/** True for the session cookie and its chunks (excludes the retired tombstone). */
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
  const names = typeof cookies.getAll === 'function'
    ? cookies.getAll().map(c => c.name).filter(isAccountCookie)
    : [];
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
// Ten grant pointers, ten token payloads, ten metadata cookies, ten choice cookies,
// one optional none-active marker and up to four overflow chunks.
export const MAX_SESSION_COOKIES = 45;
const MAX_SESSION_BYTES = 12 * 3900;
const GRANT_PREFIX = 'al_ummah_session.g.';
const NONE_ACTIVE = 'al_ummah_session.none';
export const LEGACY_RETIRED_COOKIE = 'al_ummah_session.retired';
const PREFIX = 'al_ummah_session.account.';
const META_PREFIX = 'al_ummah_session.meta.';
/**
 * Who the account acts as (its own profile, or one channel) and when it was made the active account.
 * Written only when the person chooses, never by a profile, channel list or token load: those read the
 * session before a slow request and write it after, and put the earlier choice back while it shared
 * their cookie.
 */
const CHOICE_PREFIX = 'al_ummah_session.choice.';
const DATA_NAME = /^al_ummah_session\.(?:(?:account|choice)\.[a-zA-Z0-9_-]{1,64}|meta\.(?:legacy\.[a-zA-Z0-9_%.-]{1,192}|[a-zA-Z0-9_-]{1,64}))(?:\.[1-9]\d?)?$/;
const isAccountCookie = (name: string) => name === NONE_ACTIVE || name.startsWith(GRANT_PREFIX) || DATA_NAME.test(name);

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

interface StoredAuth {
  userId: string;
  email: string;
  accessToken: string;
  refreshToken: string;
  expiresAt?: number;
  needsSignIn?: boolean;
  refreshedAt?: number;
}

interface StoredMeta {
  userId: string;
  displayName: string;
  avatarUrl?: string;
  channels: UserSession['channels'];
  activeChannelId: string | null;
  lastActivity: number;
  activeAt: number;
  lostChannel?: UserSession['lostChannel'];
}

interface StoredChoice {
  userId: string;
  /** When the account was last made the active one (0: never since this cookie exists) */
  at: number;
  /** Absent while the person has not chosen: the account then uses its default channel */
  choice?: UserSession['choice'];
}

interface StoredLegacyMeta {
  userId: string;
  activeAt: number;
}

export function applyCookieChanges(jar: BareWriter, changes: CookieChanges): void;
export function applyCookieChanges(jar: Writer, changes: CookieChanges, options: ReturnType<typeof sessionCookieOptions>): void;
export function applyCookieChanges(jar: Writer | BareWriter, changes: CookieChanges, options?: ReturnType<typeof sessionCookieOptions>) {
  for (const [name, value] of changes) {
    if (value === null) jar.delete(name);
    else if (options) {
      const maxAge = name.startsWith(GRANT_PREFIX) || name.startsWith(META_PREFIX) || name.startsWith(CHOICE_PREFIX) ? GRANT_MAX_AGE
        : name === LEGACY_RETIRED_COOKIE ? LEGACY_RETIRED_MAX_AGE
        : options.maxAge;
      (jar as Writer).set(name, value, { ...options, maxAge });
    } else {
      jar.set(name, value);
    }
  }
}

// Only a sign-in creates a grant. A refresh updates only the token payload
// (`account.<grant>`), and profile/channel/switch updates write only metadata
// (`meta.<grant>`). A late response for a retired grant can neither recreate
// membership nor overwrite a later sign-in, and a profile/channel update can
// never roll back a token rotation.
function grantName(id: string, grant: string): string {
  return GRANT_PREFIX + (grant === 'legacy' ? 'legacy.' + encodeURIComponent(id) : grant);
}

function legacyMetaName(id: string): string {
  return META_PREFIX + 'legacy.' + encodeURIComponent(id);
}

function parseLegacySession(jar: CookieReader): { data?: SessionData; corrupt: boolean } {
  const raw = readLegacySessionValue(jar);
  if (!raw) return { corrupt: false };
  try {
    const parsed = JSON.parse(raw) as SessionData | null;
    if (parsed && typeof parsed === 'object' && parsed.accounts && typeof parsed.accounts === 'object') {
      return { data: parsed, corrupt: false };
    }
    return { corrupt: true };
  } catch {
    return { corrupt: true };
  }
}

function readChunked(jar: Pick<CookieJar, 'get'>, baseName: string): string | undefined {
  let raw = jar.get(baseName)?.value;
  if (!raw) return undefined;
  for (let i = 1; i < MAX_SESSION_COOKIES; i++) {
    const chunk = jar.get(baseName + '.' + i)?.value;
    if (!chunk) break;
    raw += chunk;
  }
  return raw;
}

function readStoredAuth(jar: Pick<CookieJar, 'get'>, grant: string, expectedUserId: string): { auth?: StoredAuth; corrupt: boolean } {
  const raw = readChunked(jar, PREFIX + grant);
  if (!raw) return { corrupt: false };
  try {
    const parsed = JSON.parse(raw) as StoredAuth | null;
    if (parsed && typeof parsed === 'object' && parsed.userId === expectedUserId && typeof parsed.accessToken === 'string') {
      return { auth: parsed, corrupt: false };
    }
    return { corrupt: true };
  } catch {
    return { corrupt: true };
  }
}

function readStoredMeta(jar: Pick<CookieJar, 'get'>, grant: string, expectedUserId: string): { meta?: StoredMeta; corrupt: boolean } {
  const raw = readChunked(jar, META_PREFIX + grant);
  if (!raw) return { corrupt: false };
  try {
    const parsed = JSON.parse(raw) as StoredMeta | null;
    if (parsed && typeof parsed === 'object' && parsed.userId === expectedUserId) {
      return { meta: parsed, corrupt: false };
    }
    return { corrupt: true };
  } catch {
    return { corrupt: true };
  }
}

function readStoredChoice(jar: Pick<CookieJar, 'get'>, grant: string, expectedUserId: string): StoredChoice | undefined {
  const raw = readChunked(jar, CHOICE_PREFIX + grant);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as StoredChoice | null;
    if (!parsed || typeof parsed !== 'object' || parsed.userId !== expectedUserId) return undefined;
    const channelId = parsed.choice?.channelId;
    const choice = parsed.choice && (channelId === null || (typeof channelId === 'string' && channelId)) ? parsed.choice : undefined;
    return { userId: parsed.userId, at: Number.isFinite(parsed.at) ? parsed.at : 0, ...(choice ? { choice } : {}) };
  } catch {
    return undefined;
  }
}

/** When the account was last made active: a late metadata write cannot lower it. */
function storedActiveAt(meta: StoredMeta | undefined, choice: StoredChoice | undefined): number {
  const metaAt = typeof meta?.activeAt === 'number' && Number.isFinite(meta.activeAt) ? meta.activeAt : 0;
  return Math.max(metaAt, choice?.at ?? 0);
}

function readLegacyMetaActiveAt(jar: Pick<CookieJar, 'get'>, id: string): number {
  const raw = jar.get(legacyMetaName(id))?.value;
  if (!raw) return 0;
  try {
    const parsed = JSON.parse(raw) as StoredLegacyMeta | null;
    if (parsed && typeof parsed === 'object' && parsed.userId === id && typeof parsed.activeAt === 'number' && Number.isFinite(parsed.activeAt)) {
      return parsed.activeAt;
    }
  } catch {
    // ignore malformed legacy selection override
  }
  return 0;
}

function readAllGrantEntries(jar: CookieJar): Array<{ id: string; grant: string }> {
  const entries: Array<{ id: string; grant: string }> = [];
  if (typeof jar.getAll !== 'function') return entries;
  for (const { name, value: id } of jar.getAll()) {
    if (!name.startsWith(GRANT_PREFIX) || !isSafeAccountKey(id)) continue;
    const key = name.slice(GRANT_PREFIX.length);
    if (key === 'legacy.' + encodeURIComponent(id)) entries.push({ id, grant: 'legacy' });
    else if (/^[a-zA-Z0-9_-]{1,64}$/.test(key) && key !== 'legacy') entries.push({ id, grant: key });
  }
  return entries;
}

function combineAccount(auth: StoredAuth, meta?: StoredMeta, stored?: StoredChoice): UserSession {
  const choice = stored?.choice;
  const chosenId = choice ? choice.channelId : meta?.activeChannelId ?? null;
  // Access to the chosen channel ended (confirmed by the API): the own profile until the person chooses again
  const activeChannelId = chosenId && meta?.lostChannel?.id === chosenId ? null : chosenId;
  const channels = Array.isArray(meta?.channels) ? meta.channels : [];
  // A list written by a load older than the choice may miss the chosen channel
  const missing = activeChannelId && choice?.channel?.id === activeChannelId && !channels.some(c => c.id === activeChannelId);
  const lastActivity = Math.max(meta?.lastActivity ?? 0, auth.refreshedAt ?? 0);
  return {
    userId: auth.userId,
    email: auth.email,
    displayName: meta?.displayName || auth.email,
    ...(meta?.avatarUrl !== undefined ? { avatarUrl: meta.avatarUrl } : {}),
    accessToken: auth.accessToken,
    refreshToken: auth.refreshToken,
    ...(auth.expiresAt !== undefined ? { expiresAt: auth.expiresAt } : {}),
    ...(auth.needsSignIn ? { needsSignIn: true } : {}),
    channels: missing ? [choice.channel!, ...channels] : channels,
    activeChannelId,
    ...(choice ? { choice } : {}),
    ...(meta?.lostChannel ? { lostChannel: meta.lostChannel } : {}),
    lastActivity,
  };
}

function grantActiveAt(jar: Pick<CookieJar, 'get'>, grant: string, id: string, legacy?: SessionData): number {
  if (grant === 'legacy') {
    const base = legacy?.activeUserId === id ? 1 : 0;
    return Math.max(base, readLegacyMetaActiveAt(jar, id));
  }
  return storedActiveAt(readStoredMeta(jar, grant, id).meta, readStoredChoice(jar, grant, id));
}

function readGrants(jar: CookieJar, legacy?: SessionData): Map<string, string> {
  const grants = new Map<string, string>();
  const rank = new Map<string, [number, number, number]>();
  for (const { id, grant } of readAllGrantEntries(jar)) {
    const isNonLegacy = grant === 'legacy' ? 0 : 1;
    const hasAuth = grant === 'legacy'
      ? (legacy && Object.hasOwn(legacy.accounts, id) ? 1 : 0)
      : (readStoredAuth(jar, grant, id).auth ? 1 : 0);
    const activeAt = grantActiveAt(jar, grant, id, legacy);
    const score: [number, number, number] = [isNonLegacy, hasAuth, activeAt];
    const prev = rank.get(id);
    if (!prev || score[0] > prev[0] || (score[0] === prev[0] && (score[1] > prev[1] || (score[1] === prev[1] && score[2] >= prev[2])))) {
      grants.set(id, grant);
      rank.set(id, score);
    }
  }
  return grants;
}

function parseNoneTs(jar: Pick<CookieJar, 'get'>): number {
  const raw = jar.get(NONE_ACTIVE)?.value;
  if (!raw) return 0;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Every account credential stored in any grant cookie (including overlapping
 * logins for the same user) plus any unretired legacy cookie, so sign-out
 * revokes every login before deleting cookies.
 */
export function readAllRevocableAccounts(jar: CookieJar): UserSession[] {
  const entries = readAllGrantEntries(jar);
  const out: UserSession[] = [];
  if (!entries.length) {
    if (jar.get(LEGACY_RETIRED_COOKIE)?.value === '1') return out;
    const { data } = parseLegacySession(jar);
    if (data) out.push(...Object.values(data.accounts));
    return out;
  }
  let legacyLoaded = false;
  let legacy: SessionData | undefined;
  for (const { id, grant } of entries) {
    if (grant === 'legacy') {
      if (!legacyLoaded) {
        legacy = parseLegacySession(jar).data;
        legacyLoaded = true;
      }
      if (legacy && Object.hasOwn(legacy.accounts, id)) out.push(legacy.accounts[id]);
      continue;
    }
    const { auth } = readStoredAuth(jar, grant, id);
    if (auth) {
      const { meta } = readStoredMeta(jar, grant, id);
      out.push(combineAccount(auth, meta, readStoredChoice(jar, grant, id)));
    }
  }
  return out;
}

/**
 * Picks the most recently active account id from `candidateIds` according to the
 * browser's stored selection timestamps, falling back to `candidateIds[0]`.
 */
export function mostRecentAccountId(jar: CookieJar, candidateIds: string[]): string {
  if (candidateIds.length <= 1) return candidateIds[0] ?? '';
  const { data: legacy } = parseLegacySession(jar);
  const grants = readGrants(jar, legacy);
  let bestId = candidateIds[0];
  let bestAt = -1;
  for (const id of candidateIds) {
    const grant = grants.get(id);
    const at = grant ? grantActiveAt(jar, grant, id, legacy) : (legacy?.activeUserId === id ? 1 : 0);
    if (at > bestAt) {
      bestAt = at;
      bestId = id;
    }
  }
  return bestId;
}

export function readSessionValue(jar: CookieJar): string | undefined {
  const entries = readAllGrantEntries(jar);
  if (!entries.length) {
    if (jar.get(LEGACY_RETIRED_COOKIE)?.value === '1') return undefined;
    return readLegacySessionValue(jar);
  }
  const legacyParsed = entries.some(e => e.grant === 'legacy') ? parseLegacySession(jar) : { data: undefined, corrupt: false };
  const grants = readGrants(jar, legacyParsed.data);
  const accounts: Record<string, UserSession> = Object.create(null);
  const activeTimes = new Map<string, number>();
  let maxUnusableActiveAt = -1;

  for (const { id, grant } of entries) {
    if (grant === 'legacy') {
      if (legacyParsed.corrupt) {
        maxUnusableActiveAt = Math.max(maxUnusableActiveAt, Math.max(1, readLegacyMetaActiveAt(jar, id)));
      } else if (!legacyParsed.data || !Object.hasOwn(legacyParsed.data.accounts, id)) {
        const legacyOverride = readLegacyMetaActiveAt(jar, id);
        if (legacyOverride > 0) maxUnusableActiveAt = Math.max(maxUnusableActiveAt, legacyOverride);
      }
      continue;
    }
    const { auth, corrupt: authCorrupt } = readStoredAuth(jar, grant, id);
    const { meta, corrupt: metaCorrupt } = readStoredMeta(jar, grant, id);
    if (!auth) {
      // Missing or corrupt credentials for any grant (including a newer
      // duplicate grant for the same user) whose metadata shows it was active
      // must block silent promotion of another account before revocation checks.
      const at = meta && typeof meta.activeAt === 'number' && Number.isFinite(meta.activeAt)
        ? storedActiveAt(meta, readStoredChoice(jar, grant, id))
        : (authCorrupt || metaCorrupt ? Number.POSITIVE_INFINITY : 0);
      if (at > 0) maxUnusableActiveAt = Math.max(maxUnusableActiveAt, at);
    } else if (metaCorrupt) {
      maxUnusableActiveAt = Math.max(maxUnusableActiveAt, Number.POSITIVE_INFINITY);
    }
  }

  for (const [id, grant] of grants) {
    if (grant === 'legacy') {
      if (!legacyParsed.corrupt && legacyParsed.data && Object.hasOwn(legacyParsed.data.accounts, id)) {
        accounts[id] = legacyParsed.data.accounts[id];
        activeTimes.set(id, grantActiveAt(jar, 'legacy', id, legacyParsed.data));
      }
      continue;
    }
    const { auth } = readStoredAuth(jar, grant, id);
    if (!auth) continue;
    const { meta } = readStoredMeta(jar, grant, id);
    const choice = readStoredChoice(jar, grant, id);
    accounts[id] = combineAccount(auth, meta, choice);
    activeTimes.set(id, storedActiveAt(meta, choice));
  }

  // Keep indexed sessions distinct from "no session" even when all payloads are
  // corrupt or missing, so callers never fall back to unrelated legacy cookies.
  if (!Object.keys(accounts).length) {
    return JSON.stringify({ activeUserId: '', activeChannelId: null, accounts });
  }

  const noneTs = parseNoneTs(jar);
  let bestId = '';
  let bestAt = -1;
  for (const id of Object.keys(accounts)) {
    if (accounts[id].needsSignIn) continue;
    const at = activeTimes.get(id) ?? 0;
    if (at > bestAt) {
      bestAt = at;
      bestId = id;
    }
  }
  const blockedByNone = noneTs > 0 && bestAt <= noneTs;
  const blockedByUnusable = maxUnusableActiveAt >= 0 && maxUnusableActiveAt >= bestAt;
  const activeUserId = blockedByNone || blockedByUnusable ? '' : bestId;
  return JSON.stringify({
    activeUserId,
    activeChannelId: activeUserId ? (accounts[activeUserId]?.activeChannelId ?? null) : null,
    accounts,
  });
}

function sameAuth(a: StoredAuth | undefined, b: StoredAuth): boolean {
  if (!a) return false;
  return a.userId === b.userId
    && a.email === b.email
    && a.accessToken === b.accessToken
    && a.refreshToken === b.refreshToken
    && a.expiresAt === b.expiresAt
    && Boolean(a.needsSignIn) === Boolean(b.needsSignIn);
}

function sameMetaFields(a: StoredMeta | undefined, b: StoredMeta): boolean {
  if (!a) return false;
  return a.userId === b.userId
    && a.displayName === b.displayName
    && a.avatarUrl === b.avatarUrl
    && a.activeChannelId === b.activeChannelId
    && a.activeAt === b.activeAt
    && a.lostChannel?.id === b.lostChannel?.id
    && JSON.stringify(a.channels) === JSON.stringify(b.channels);
}

function winnerOf(accounts: Record<string, UserSession>, activeTimes: Map<string, number>, noneTs: number): string {
  let bestId = '';
  let bestAt = -1;
  for (const id of Object.keys(accounts)) {
    if (accounts[id].needsSignIn) continue;
    const at = activeTimes.get(id) ?? 0;
    if (at > bestAt) {
      bestAt = at;
      bestId = id;
    }
  }
  if (noneTs > 0 && bestAt <= noneTs) return '';
  return bestId;
}

/** Keeps an unrevoked overlapping grant's cookies intact so logout can revoke every login. */
function preserveGrantCookies(jar: CookieJar, desired: Map<string, string>, id: string, grant: string): void {
  const gName = grantName(id, grant);
  const gVal = jar.get(gName)?.value;
  if (gVal !== undefined) desired.set(gName, gVal);
  if (grant === 'legacy') {
    const mName = legacyMetaName(id);
    const mVal = jar.get(mName)?.value;
    if (mVal !== undefined) desired.set(mName, mVal);
    return;
  }
  for (const base of [PREFIX + grant, META_PREFIX + grant, CHOICE_PREFIX + grant]) {
    const first = jar.get(base)?.value;
    if (first === undefined) continue;
    desired.set(base, first);
    for (let i = 1; i < MAX_SESSION_COOKIES; i++) {
      const name = base + '.' + i;
      const chunk = jar.get(name)?.value;
      if (chunk === undefined) break;
      desired.set(name, chunk);
    }
  }
}

export function sessionCookieChanges(
  jar: CookieJar, data: SessionData, signedIn: Set<string> = new Set(),
): CookieChanges {
  const { data: legacy } = parseLegacySession(jar);
  const allEntries = readAllGrantEntries(jar);
  const before = readGrants(jar, legacy);
  const existingNoneTs = parseNoneTs(jar);
  // Keep each pre-upgrade account in its old cookie until its next sign-in.
  // A refresh already in flight during the upgrade writes that namespace only.
  const indexed = before.size > 0 || !legacy || signedIn.size > 0;
  const accountEntries = Object.entries(data.accounts);
  if (signedIn.size > 0 && accountEntries.length > MAX_ACCOUNTS) throw new Error('Too many accounts');

  // Compute each account's grant and existing activeAt timestamp.
  const grantById = new Map<string, string>();
  const existingAuthById = new Map<string, StoredAuth | undefined>();
  const existingMetaById = new Map<string, StoredMeta | undefined>();
  const existingChoiceById = new Map<string, StoredChoice | undefined>();
  const bumpedIds = new Set<string>();
  const activeTimes = new Map<string, number>();
  let maxExistingAt = existingNoneTs;

  for (const [id] of accountEntries) {
    if (!isSafeAccountKey(id)) throw new Error('Invalid user id');
    const oldGrant = before.get(id) ?? (!before.size && legacy && Object.hasOwn(legacy.accounts, id) ? 'legacy' : undefined);
    const grant = (!signedIn.has(id) && oldGrant) || crypto.randomUUID();
    grantById.set(id, grant);
    if (grant === 'legacy') {
      const at = grantActiveAt(jar, 'legacy', id, legacy);
      activeTimes.set(id, at);
      maxExistingAt = Math.max(maxExistingAt, at);
    } else if (!signedIn.has(id) && oldGrant === grant) {
      const { auth } = readStoredAuth(jar, grant, id);
      const { meta } = readStoredMeta(jar, grant, id);
      existingAuthById.set(id, auth);
      existingMetaById.set(id, meta);
      const choice = readStoredChoice(jar, grant, id);
      existingChoiceById.set(id, choice);
      const at = storedActiveAt(meta, choice);
      activeTimes.set(id, at);
      maxExistingAt = Math.max(maxExistingAt, at);
    } else {
      activeTimes.set(id, 0);
    }
  }

  // Decide selection timestamps without touching any unrelated account:
  // - New sign-ins and explicit switches bump ONLY the active account's activeAt.
  // - Removing the active account when the next active account already leads
  //   by activeAt writes NOTHING to any remaining account, so a concurrent
  //   sign-in stays active.
  let nextNoneTs = existingNoneTs;
  const targetActiveId = data.activeUserId;
  if (indexed && accountEntries.length > 0) {
    if (targetActiveId === '') {
      if (winnerOf(data.accounts, activeTimes, existingNoneTs) !== '') {
        nextNoneTs = Math.max(Date.now(), maxExistingAt + 1);
      }
    } else if (Object.hasOwn(data.accounts, targetActiveId)) {
      const currentWinner = winnerOf(data.accounts, activeTimes, existingNoneTs);
      if (signedIn.has(targetActiveId) || currentWinner !== targetActiveId) {
        const bumped = Math.max(Date.now(), maxExistingAt + 1);
        activeTimes.set(targetActiveId, bumped);
        bumpedIds.add(targetActiveId);
        maxExistingAt = bumped;
      }
    }
  }

  const desired = new Map<string, string>();
  const legacyAccounts: Record<string, UserSession> = Object.create(null);

  for (const [id, account] of accountEntries) {
    const grant = grantById.get(id)!;
    if (indexed) desired.set(grantName(id, grant), id);
    if (grant === 'legacy') {
      legacyAccounts[id] = account;
      const legacyAt = activeTimes.get(id) ?? 0;
      if (indexed && legacyAt > 1) {
        const existingOverride = readLegacyMetaActiveAt(jar, id);
        const raw = existingOverride === legacyAt
          ? (jar.get(legacyMetaName(id))?.value ?? JSON.stringify({ userId: id, activeAt: legacyAt }))
          : JSON.stringify({ userId: id, activeAt: legacyAt });
        desired.set(legacyMetaName(id), raw);
      }
      continue;
    }

    const prevAuth = existingAuthById.get(id);
    const nextAuthBase: StoredAuth = {
      userId: account.userId,
      email: account.email,
      accessToken: account.accessToken,
      refreshToken: account.refreshToken,
      ...(account.expiresAt !== undefined ? { expiresAt: account.expiresAt } : {}),
      ...(account.needsSignIn ? { needsSignIn: true } : {}),
    };
    const authChanged = !sameAuth(prevAuth, nextAuthBase);
    const nextAuth: StoredAuth = {
      ...nextAuthBase,
      ...(authChanged
        ? (account.lastActivity ? { refreshedAt: account.lastActivity } : {})
        : (prevAuth?.refreshedAt !== undefined ? { refreshedAt: prevAuth.refreshedAt } : {})),
    };
    const authRaw = authChanged
      ? JSON.stringify(nextAuth)
      : (readChunked(jar, PREFIX + grant) ?? JSON.stringify(nextAuth));
    splitSessionValue(authRaw).forEach((chunk, i) =>
      desired.set(PREFIX + grant + (i ? '.' + i : ''), chunk));

    const prevMeta = existingMetaById.get(id);
    const prevEffectiveLastActivity = Math.max(prevMeta?.lastActivity ?? 0, prevAuth?.refreshedAt ?? 0);
    const nextMetaBase: StoredMeta = {
      userId: account.userId,
      displayName: account.displayName,
      ...(account.avatarUrl !== undefined ? { avatarUrl: account.avatarUrl } : {}),
      channels: account.channels,
      activeChannelId: account.activeChannelId,
      lastActivity: account.lastActivity,
      activeAt: activeTimes.get(id) ?? 0,
      ...(account.lostChannel ? { lostChannel: account.lostChannel } : {}),
    };
    // Compare against prevEffectiveLastActivity (not just prevMeta.lastActivity)
    // so an earlier token rotation on A never makes a later refresh of B emit
    // A's metadata cookie.
    const metaChanged = !sameMetaFields(prevMeta, nextMetaBase)
      || (!authChanged && prevEffectiveLastActivity !== nextMetaBase.lastActivity);
    const metaRaw = metaChanged
      ? JSON.stringify(nextMetaBase)
      : (readChunked(jar, META_PREFIX + grant) ?? JSON.stringify(nextMetaBase));
    splitSessionValue(metaRaw).forEach((chunk, i) =>
      desired.set(META_PREFIX + grant + (i ? '.' + i : ''), chunk));

    // The choice: rewritten only by a request that changed it or made this account active
    const prevChoice = existingChoiceById.get(id);
    const choiceChanged = bumpedIds.has(id) || JSON.stringify(prevChoice?.choice) !== JSON.stringify(account.choice);
    if (choiceChanged || prevChoice) {
      const nextChoice: StoredChoice = { userId: account.userId, at: activeTimes.get(id) ?? 0, ...(account.choice ? { choice: account.choice } : {}) };
      const choiceRaw = choiceChanged ? JSON.stringify(nextChoice) : readChunked(jar, CHOICE_PREFIX + grant)!;
      splitSessionValue(choiceRaw).forEach((chunk, i) =>
        desired.set(CHOICE_PREFIX + grant + (i ? '.' + i : ''), chunk));
    }
  }

  // Never silently discard an unrevoked overlapping grant for an account that
  // is still signed in on an ordinary refresh/profile/switch write; logout and
  // removeAccount revoke every grant for that user before removing it.
  if (indexed) {
    for (const { id, grant } of allEntries) {
      if (Object.hasOwn(data.accounts, id) && !signedIn.has(id) && grantById.get(id) !== grant) {
        preserveGrantCookies(jar, desired, id, grant);
        if (grant === 'legacy' && legacy && Object.hasOwn(legacy.accounts, id)) {
          legacyAccounts[id] = legacy.accounts[id];
        }
      }
    }
  }

  if (Object.keys(legacyAccounts).length && legacy) {
    const activeUserId = indexed ? legacy.activeUserId : data.activeUserId;
    const value = JSON.stringify({
      ...legacy, activeUserId,
      activeChannelId: indexed ? legacyAccounts[activeUserId]?.activeChannelId ?? null : data.activeChannelId,
      accounts: legacyAccounts,
    });
    splitSessionValue(value).forEach((chunk, i) => desired.set(i ? SESSION_COOKIE_NAME + '.' + i : SESSION_COOKIE_NAME, chunk));
  }

  if (indexed && accountEntries.length > 0 && nextNoneTs > 0 && targetActiveId === '') {
    desired.set(NONE_ACTIVE, String(nextNoneTs));
  } else if (indexed && accountEntries.length > 0 && existingNoneTs > 0) {
    // Keep any existing none-marker untouched unless explicitly clearing all accounts,
    // since any newer activeAt > existingNoneTs already supersedes it without needing
    // to mutate a shared cookie.
    desired.set(NONE_ACTIVE, String(existingNoneTs));
  }

  const sizes = Array.from(desired, ([name, value]) => name.length + 1 + encodeURIComponent(value).length);
  const totalBytes = sizes.reduce((total, size) => total + size, 0);
  if (sizes.some(size => size > BROWSER_COOKIE_LIMIT)
      || (signedIn.size > 0 && (desired.size > MAX_SESSION_COOKIES || totalBytes > MAX_SESSION_BYTES))) {
    throw new Error('Session exceeds the cookie size limit');
  }

  const changes: CookieChanges = new Map();
  for (const [name, value] of desired) {
    if (jar.get(name)?.value !== value) changes.set(name, value);
  }
  if (typeof jar.getAll === 'function') {
    for (const { name } of jar.getAll()) {
      if (!desired.has(name) && (name === SESSION_COOKIE_NAME || /^al_ummah_session\.\d+$/.test(name) || isAccountCookie(name))) {
        changes.set(name, null);
      }
    }
  }
  // Whenever the last legacy account leaves the aggregate cookie, set the
  // 31-day tombstone so even if remaining indexed accounts sign out before an
  // in-flight pre-migration refresh lands, that refresh cannot restore it.
  if (!Object.keys(legacyAccounts).length && jar.get(SESSION_COOKIE_NAME) !== undefined) {
    changes.set(LEGACY_RETIRED_COOKIE, '1');
  }
  return changes;
}
