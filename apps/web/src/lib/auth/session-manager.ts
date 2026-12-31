/**
 * Session Manager for Multi-Account and Multi-Channel Support
 *
 * This service manages multiple user accounts and channels in HttpOnly cookies.
 * It provides a centralized way to handle account switching, channel selection,
 * and token management for all authenticated users.
 *
 * Security: Uses HttpOnly + Secure + SameSite cookies (no encryption).
 * Tokens are protected by HTTPS in transit and HttpOnly prevents XSS access.
 */

import { cookies, headers } from 'next/headers';
import type { AccessibleChannel, User } from '@al-ummah/shared-types';
import { getOpenAuthClient } from "./openauth-client";
import { subjects } from '../auth';
import { logger } from '@/lib/logger-server';
import {
  SessionInfrastructureError,
  isNextControlFlowError,
  isOutsideRequestScopeError,
  reportWebServerError,
  safeErrorMeta,
} from '@/lib/errors/server-report';
import { isSafeAccountKey, ownAccount } from './own-account';
import {
  applyCookieChanges,
  LEGACY_RETIRED_COOKIE,
  legacyRetiredCookieOptions,
  MAX_ACCOUNTS,
  mostRecentAccountId,
  readAllRevocableAccounts,
  SESSION_COOKIE_NAME,
  sessionCookieChanges,
  deleteSessionCookies,
  presentSessionCookieNames,
  readSessionValue,
  sessionCookieOptions,
} from './session-cookie';

/** This request's Host header (null outside a request: the cookie then stays Secure in production). */
async function requestHost(): Promise<string | null> {
  try {
    return (await headers()).get('host');
  } catch (error) {
    if (isNextControlFlowError(error) || error instanceof SessionInfrastructureError) throw error;
    return null;
  }
}
import {
  applyKnownRotations,
  computeExpiresAt,
  forgetRotations,
  mergeSessionTokens,
  refreshAccountInSession,
  shouldRefresh,
  type AccountRefreshResult,
} from './token-refresh';
import { revokeTokensOnSignOut } from './revoke-on-sign-out';
import { webTokenRevocationStatus, type RevocationStatus } from './token-revocation';

/**
 * Every account's access token as this request read it from the cookie,
 * before any rotation or merge replaced it. A sign-out revokes the token the
 * browser held (by hash when it has no sid), so a replacement this request got
 * since must not outlive it: both generations are checked. Kept off the
 * serialized JSON (a symbol key).
 */
const READ_TOKENS = Symbol('readTokens');
/** Accounts that signed in during this request: their earlier tokens no longer count. */
const SIGNED_IN = Symbol('signedIn');
type TrackedSession = SessionData & { [READ_TOKENS]?: Map<string, string>; [SIGNED_IN]?: Set<string> };

function rememberReadTokens(data: SessionData): void {
  const tracked = data as TrackedSession;
  tracked[READ_TOKENS] = new Map(
    Object.entries(data.accounts)
      .filter(([, account]) => typeof account?.accessToken === 'string' && account.accessToken)
      .map(([userId, account]) => [userId, account.accessToken]),
  );
}

/** Revoked when any generation is revoked; unknown when none is but one could not be checked. */
function combineStatuses(statuses: RevocationStatus[]): RevocationStatus {
  if (statuses.includes('revoked')) return 'revoked';
  if (statuses.includes('unknown')) return 'unknown';
  return 'live';
}


// Session configuration
const COOKIE_SIZE_WARNING_THRESHOLD = 3072; // 3KB: more than one account's worth
const COOKIE_SIZE_MAX = 4096; // 4KB: one cookie; bigger sessions are split into chunks

// First-paint channel cache (pure, shared with the client's live list)
export { MAX_CACHED_CHANNELS, cacheChannels, isCacheableChannel, toSessionChannel, type SessionChannel } from '../channels/session-cache';
import { cacheChannels, isCacheableChannel, toSessionChannel, type SessionChannel } from '../channels/session-cache';
import { userDisplayName } from '@/lib/display-name';

// Types
export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
  expiresIn?: number;
}

export interface UserSession {
  userId: string;
  email: string;
  displayName: string;
  avatarUrl?: string;
  accessToken: string;
  refreshToken: string;
  /**
   * When accessToken expires (epoch ms). Missing in cookies written before it
   * existed; token-refresh.ts then reads the JWT `exp` instead.
   */
  expiresAt?: number;
  /**
   * The issuer rejected the refresh token: the account must sign in again.
   * Its tokens are never sent; getActiveSession() treats it as signed out.
   */
  needsSignIn?: boolean;
  /** First-paint cache of the account's channels (cacheChannels), not the live list */
  channels: SessionChannel[];
  /** Who the account acts as: a channel, or null for the person's own profile */
  activeChannelId: string | null;
  /**
   * What the person chose, own profile included (null). Absent until they choose: only then may a
   * default be picked. The channel's details are kept so it can be shown when a list misses it.
   */
  choice?: { channelId: string | null; channel?: SessionChannel };
  /** The chosen channel this account can no longer use, until the person chooses again */
  lostChannel?: { id: string; name: string; nameLocalized?: Record<string, string> };
  lastActivity: number;
}

/**
 * No choice was ever made or defaulted. An account without a stored choice but with cached channels
 * had its own profile chosen (sessions from before the choice was stored).
 */
function isUndecided(account: UserSession): boolean {
  return !account.choice && !account.activeChannelId && !account.lostChannel && account.channels.length === 0;
}

export interface SessionData {
  activeUserId: string;
  activeChannelId: string | null;
  accounts: Record<string, UserSession>;
}

export interface SessionContext {
  // Active user info
  userId: string;
  accessToken: string;
  refreshToken: string;
  /** When accessToken expires (epoch ms), when known */
  expiresAt?: number;
  email: string;
  displayName: string;
  avatarUrl?: string;

  // Active channel info (if selected)
  channelId?: string;
  channelName?: string;
  channel?: SessionChannel;
  /** The channel the person acted as until their access ended (they act as themselves now) */
  lostChannel?: UserSession['lostChannel'];
  /** The account never had a channel to choose: its first one becomes active */
  undecided?: boolean;

  // Available accounts and the first-paint channel cache
  availableAccounts: AccountInfo[];
  availableChannels: SessionChannel[];
}

export interface AccountInfo {
  userId: string;
  email: string;
  displayName: string;
  avatarUrl?: string;
  isActive: boolean;
  channelsCount: number;
  /** The account's sign-in has ended (refresh token rejected) */
  needsSignIn?: boolean;
}

/** Result of SessionManager.refreshAccount */
export type RefreshAccountResult =
  | AccountRefreshResult
  /** The token was still fresh (or another request already renewed it) */
  | 'fresh'
  /** Cookies cannot be written here (Server Component render): not refreshed */
  | 'read-only';

/**
 * Main SessionManager class
 */
export class SessionManager {
  /**
   * Get the current session data from cookies.
   *
   * Returns null ONLY when the visitor genuinely has no session (or has a
   * corrupt/unparseable cookie, which is logged and reported). Infrastructure
   * or runtime failures are logged, reported to the admin Errors page, and
   * rethrown as SessionInfrastructureError instead of silently signing users out (#302).
   */
  private static async getSessionData(): Promise<SessionData | null> {
    let cookieStore: Awaited<ReturnType<typeof cookies>>;
    let sessionValue: string | undefined;
    try {
      cookieStore = await cookies();
      sessionValue = readSessionValue(cookieStore);
    } catch (error) {
      if (isNextControlFlowError(error)) throw error;
      if (isOutsideRequestScopeError(error)) return null;
      logger.error('[SessionManager] Failed to read session cookies', safeErrorMeta(error));
      await reportWebServerError(error, { route: 'auth:session-manager', extra: { stage: 'read_cookies' } });
      throw new SessionInfrastructureError('Failed to read session cookies', error);
    }

    if (!sessionValue) {
      // Try to migrate from legacy cookies
      return await this.migrateFromLegacy();
    }

    // Parse JSON from the cookie (and its chunks)
    let sessionData: SessionData;
    try {
      const parsed = JSON.parse(sessionValue) as SessionData | null;
      if (!parsed || typeof parsed !== 'object' || !parsed.accounts || typeof parsed.accounts !== 'object') {
        throw new SyntaxError('Session cookie missing accounts map');
      }
      sessionData = parsed;
      rememberReadTokens(sessionData);
    } catch (error) {
      logger.warn('[SessionManager] Malformed session cookie', safeErrorMeta(error));
      await reportWebServerError(error, { route: 'auth:session-manager', extra: { stage: 'parse_cookie' } });
      return null;
    }

    try {
      // Another request in this isolate may have rotated a refresh token this
      // cookie still holds; use the newer pair (persisted on the next write)
      applyKnownRotations(sessionData);
    } catch (error) {
      if (isNextControlFlowError(error)) throw error;
      logger.error('[SessionManager] Failed to process session data', safeErrorMeta(error));
      await reportWebServerError(error, { route: 'auth:session-manager', extra: { stage: 'process_session' } });
      throw new SessionInfrastructureError('Failed to process session data', error);
    }

    // A signed-out account is never read back: a response that left before
    // the sign-out can still land after it and restore the account. Saved
    // where cookies are writable, so the next request removes it for good.
    if ((await this.dropRevokedAccounts(sessionData)).length > 0) {
      await this.persistIfWritable(sessionData);
      if (Object.keys(sessionData.accounts).length === 0) return null;
    }
    return sessionData;
  }

  /**
   * The account's revocation status over every generation of its token this
   * request has seen: the current one, the one read from the cookie, and any
   * `others` (the cookie as it is now, the token an API refused).
   */
  private static async accountStatus(
    data: SessionData | null,
    userId: string,
    account: Pick<UserSession, 'accessToken' | 'userId'>,
    others: Array<string | undefined> = [],
  ): Promise<RevocationStatus> {
    const tracked = data as TrackedSession | null;
    const fresh = tracked?.[SIGNED_IN]?.has(userId) ?? false;
    const tokens = new Set<string>();
    if (account.accessToken) tokens.add(account.accessToken);
    if (!fresh) {
      const read = tracked?.[READ_TOKENS]?.get(userId);
      if (read) tokens.add(read);
      for (const token of others) if (token) tokens.add(token);
    }
    if (tokens.size === 0) return 'live';
    const owner = account.userId || userId;
    return combineStatuses(await Promise.all([...tokens].map((token) => webTokenRevocationStatus(token, owner))));
  }

  /**
   * Removes the accounts whose token is revoked in any generation (signed out
   * here, in another app, or ended by Auth) from `data`. When the active one
   * goes, the next active account is one known to be live and not waiting
   * for a new sign-in; an account whose revocation cannot be checked stays
   * stored but is not made active, and with no usable account none is. Returns the removed user ids.
   */
  private static async dropRevokedAccounts(data: SessionData, others: Map<string, string> = new Map()): Promise<string[]> {
    const entries = Object.entries(data.accounts).filter(([, account]) => account);
    // Only a known revocation drops an account: an unavailable revocation list
    // (KV outage) must not sign anyone out
    const statuses = await Promise.all(entries.map(([userId, account]) =>
      this.accountStatus(data, userId, account, [others.get(userId)])));
    const dropped = entries.filter((_, i) => statuses[i] === 'revoked').map(([userId]) => userId);
    for (const userId of dropped) {
      delete data.accounts[userId];
      forgetRotations(userId);
    }
    if (dropped.length > 0 && !ownAccount(data.accounts, data.activeUserId)) {
      // Not revoked is not enough: an account waiting for a new sign-in is
      // unusable, and making it active showed the user as signed out
      const next = entries.find(([userId], i) => statuses[i] === 'live' && ownAccount(data.accounts, userId)
        && !ownAccount(data.accounts, userId)?.needsSignIn)?.[0];
      data.activeUserId = next ?? '';
      data.activeChannelId = next ? data.accounts[next].activeChannelId : null;
    }
    return dropped;
  }

  /**
   * Whether this account's token may be sent: never when revoked in any
   * generation; the active account also through a revocation-list outage
   * (nobody is signed out by one); any other account only when known live.
   */
  private static async mayForward(userId: string, token: string, others: Array<string | undefined> = []): Promise<boolean> {
    const sessionData = await this.getSessionData();
    const account = sessionData ? ownAccount(sessionData.accounts, userId) : null;
    if (!sessionData || !account) return false;
    const status = await this.accountStatus(sessionData, userId, { accessToken: token, userId }, [account.accessToken, ...others]);
    if (status === 'revoked') return false;
    return status === 'live' || userId === sessionData.activeUserId;
  }

  /**
   * True when the account's token is known not to be revoked in any generation
   * this request has seen (false when revoked or unknown).
   */
  private static async tokenIsLive(account: Pick<UserSession, 'accessToken' | 'userId'>, data?: SessionData | null): Promise<boolean> {
    const sessionData = data === undefined ? await this.getSessionData() : data;
    return (await this.accountStatus(sessionData, account.userId, account)) === 'live';
  }

  /**
   * Save session data to cookies
   */
  private static async setSessionData(data: SessionData | null): Promise<void> {
    const cookieStore = await cookies();
    const present = presentSessionCookieNames(cookieStore);

    if (!data) {
      const hadLegacy = cookieStore.get(SESSION_COOKIE_NAME) !== undefined;
      deleteSessionCookies(cookieStore, present);
      if (hadLegacy) {
        cookieStore.set(LEGACY_RETIRED_COOKIE, '1', legacyRetiredCookieOptions(await requestHost()));
      }
      return;
    }

    const current = readSessionValue(cookieStore);
    const stored = this.parseSessionCookie(current);
    // The tokens in the cookie now, before the merge below may swap them in
    const storedTokens = new Map(Object.entries(stored?.accounts ?? {})
      .filter(([, account]) => typeof account?.accessToken === 'string')
      .map(([userId, account]) => [userId, account.accessToken]));

    // Never write an older token pair over a newer one: the cookie may have
    // been rewritten (e.g. by a token refresh) since `data` was read. Except
    // for an account this request signed in: its new pair always wins, even
    // over an old one with the same iat and a later expiry (that pair may be
    // the signed-out one, and the revocation check below would then drop the
    // account the user just signed in to).
    const signedIn = (data as TrackedSession)[SIGNED_IN];
    if (stored?.accounts && signedIn) for (const userId of signedIn) delete stored.accounts[userId];
    mergeSessionTokens(stored, data);
    applyKnownRotations(data);

    // Never write a signed-out account back: `data` may have been read before
    // the sign-out (a refresh, a switch), and this response can land after it.
    // Every generation counts: the token as read, the cookie's, the merged one.
    await this.dropRevokedAccounts(data, storedTokens);
    // Serialize to JSON
    const jsonValue = JSON.stringify(data);

    // Nothing changed (e.g. the periodic channel refresh): skip the write. A
    // cookie set in a Server Action makes Next re-render the whole route, which
    // refetched the page's data and churned the DOM under the user's taps.
    if (current === jsonValue) {
      return;
    }

    applyCookieChanges(cookieStore, sessionCookieChanges(cookieStore, data, signedIn), sessionCookieOptions(await requestHost()));
  }

  private static parseSessionCookie(value: string | undefined): SessionData | null {
    if (!value) return null;
    try {
      return JSON.parse(value) as SessionData;
    } catch {
      return null;
    }
  }

  /** The session cookie as it is now in this request (no legacy migration). */
  private static async readStoredSession(): Promise<SessionData | null> {
    const cookieStore = await cookies();
    return this.parseSessionCookie(readSessionValue(cookieStore));
  }

  /**
   * True when this context may write cookies (Route Handler, Server Action).
   * Checked BEFORE spending a refresh token: a rotated token that cannot be
   * saved is lost, and the old one dies after the issuer's 60 s reuse window.
   */
  private static async canWriteCookies(): Promise<boolean> {
    try {
      const cookieStore = await cookies();
      // A read-only render rejects even deleting an absent cookie. Probe a
      // reserved, valueless name so a late response cannot reissue any grant.
      cookieStore.delete('al_ummah_write_probe');
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Saves a clean-up of the session where cookies are writable (Route
   * Handlers, Server Actions) and skips it during a Server Component render,
   * where cookies().set() throws. Reads must never fail because a write is not
   * allowed: that turned signed-in renders into signed-out ones (#288).
   */
  private static async persistIfWritable(data: SessionData | null): Promise<void> {
    try {
      await this.setSessionData(data);
    } catch (error) {
      logger.debug('[SessionManager] Session clean-up not saved (read-only cookies in this render)', {
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Get detailed size breakdown of cookie data
   */
  private static getCookieSizeBreakdown(data: SessionData): Record<string, string> {
    const breakdown: Record<string, string> = {};

    // Calculate size of each account
    Object.entries(data.accounts).forEach(([userId, account]) => {
      const accountSize = new Blob([JSON.stringify(account)]).size;
      breakdown[`account_${userId}`] = `${(accountSize / 1024).toFixed(2)} KB`;
    });

    // Calculate size of metadata
    const metadataSize = new Blob([JSON.stringify({
      activeUserId: data.activeUserId,
      activeChannelId: data.activeChannelId,
    })]).size;
    breakdown['metadata'] = `${(metadataSize / 1024).toFixed(2)} KB`;

    return breakdown;
  }

  /**
   * Get current session cookie size info
   */
  static async getCookieSizeInfo(): Promise<{
    sizeBytes: number;
    sizeKB: string;
    usagePercent: string;
    accountCount: number;
    isNearLimit: boolean;
    isOverLimit: boolean;
    breakdown?: Record<string, string>;
  } | null> {
    const sessionData = await this.getSessionData();
    if (!sessionData) return null;

    const jsonValue = JSON.stringify(sessionData);
    const sizeBytes = encodeURIComponent(jsonValue).length;
    const sizeKB = (sizeBytes / 1024).toFixed(2);
    const usagePercent = ((sizeBytes / COOKIE_SIZE_MAX) * 100).toFixed(1);
    const accountCount = Object.keys(sessionData.accounts).length;

    return {
      sizeBytes,
      sizeKB,
      usagePercent,
      accountCount,
      isNearLimit: sizeBytes >= COOKIE_SIZE_WARNING_THRESHOLD,
      isOverLimit: sizeBytes >= COOKIE_SIZE_MAX,
      breakdown: this.getCookieSizeBreakdown(sessionData),
    };
  }

  /**
   * Migrate from legacy single-account cookies
   */
  private static async migrateFromLegacy(): Promise<SessionData | null> {
    try {
      const cookieStore = await cookies();
      const accessToken = cookieStore.get('access_token');
      const refreshToken = cookieStore.get('refresh_token');

      if (!accessToken?.value || !refreshToken?.value) {
        return null;
      }

      // Verify and extract user info from token
      const client = await this.getAuthClient();
      const verified = await client.verify(subjects, accessToken.value, {
        refresh: refreshToken.value,
      });

      if (verified.err || !verified.subject) {
        return null;
      }

      const userInfo = verified.subject.properties;
      const userId = userInfo.id; // Extract userId from JWT subject

      // verify() refreshes an expired token, rotating the refresh token: keep
      // the new pair (the old refresh token stops working after 60 s)
      const migratedTokens = 'tokens' in verified && verified.tokens
        ? { access: verified.tokens.access, refresh: verified.tokens.refresh, expiresIn: verified.tokens.expiresIn }
        : { access: accessToken.value, refresh: refreshToken.value, expiresIn: undefined };

      // Create new session structure
      // Note: OpenAuth JWT only includes id and email (see subjects.ts)
      const sessionData: SessionData = {
        activeUserId: userId,
        activeChannelId: null,
        accounts: {
          [userId]: {
            userId,
            email: userInfo.email,
            displayName: userInfo.email, // Use email as fallback, profile API will provide actual displayName
            accessToken: migratedTokens.access,
            refreshToken: migratedTokens.refresh,
            expiresAt: computeExpiresAt(migratedTokens.access, migratedTokens.expiresIn),
            channels: [],
            activeChannelId: null,
            lastActivity: Date.now(),
          },
        },
      };

      // Save new structure (only possible outside a Server Component render;
      // the session is valid for this request either way)
      try {
        await this.setSessionData(sessionData);
        cookieStore.delete('access_token');
        cookieStore.delete('refresh_token');
      } catch (error) {
        if (error instanceof Error && error.message.startsWith(
          'Cookies can only be modified in a Server Action or Route Handler.',
        )) {
          return sessionData;
        }
        throw error;
      }

      // Load profile and channels in background (don't await to speed up migration)
      this.loadUserProfile(userId).catch(err =>
        logger.error('[SessionManager] Background profile load failed:', err)
      );
      this.loadUserChannels(userId).catch(err =>
        logger.error('[SessionManager] Background channels load failed:', err)
      );

      return sessionData;
    } catch (error) {
      if (isNextControlFlowError(error)) throw error;
      if (error instanceof SessionInfrastructureError) throw error;
      logger.error('[SessionManager] Legacy migration failed', safeErrorMeta(error));
      await reportWebServerError(error, { route: 'auth:session-manager', extra: { stage: 'legacy_migration' } });
      throw new SessionInfrastructureError('Failed to migrate legacy session', error);
    }
  }

  /**
   * Get OpenAuth client instance
   */
  private static async getAuthClient() {
    return getOpenAuthClient();
  }

  /**
   * Add a new account to the session
   */
  static async addAccount(tokens: AuthTokens, userInfo: User): Promise<void> {
    const sessionData = await this.getSessionData() || {
      activeUserId: userInfo.id,
      activeChannelId: null,
      accounts: {},
    };

    // The id comes from a verified token; still refuse a key that would write
    // to Object.prototype instead of the accounts map.
    if (!isSafeAccountKey(userInfo.id)) throw new Error('Invalid user id');
    const existing = ownAccount(sessionData.accounts, userInfo.id);

    // Check max accounts limit (signing in again to a stored account adds none)
    if (!existing && Object.keys(sessionData.accounts).length >= MAX_ACCOUNTS) {
      throw new Error(`Maximum ${MAX_ACCOUNTS} accounts allowed`);
    }

    // Add the account, or refresh the tokens of one signed in before (keeping
    // its channels and channel choice until loadUserChannels refreshes them)
    const channels = (existing?.channels ?? []).filter(c => isCacheableChannel(c, userInfo.id));
    const activeChannelId = existing?.activeChannelId ?? null;
    // A new sign-in: the account's earlier (possibly signed-out) tokens no longer count
    const tracked = sessionData as TrackedSession;
    tracked[READ_TOKENS]?.delete(userInfo.id);
    (tracked[SIGNED_IN] ??= new Set()).add(userInfo.id);
    sessionData.accounts[userInfo.id] = {
      userId: userInfo.id,
      email: userInfo.email,
      displayName: existing?.displayName || userInfo.displayName || userInfo.email,
      avatarUrl: existing?.avatarUrl,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: computeExpiresAt(tokens.accessToken, tokens.expiresIn),
      channels,
      activeChannelId,
      ...(existing?.choice ? { choice: existing.choice } : {}),
      ...(existing?.lostChannel ? { lostChannel: existing.lostChannel } : {}),
      lastActivity: Date.now(),
    };

    // The account that just signed in is the one the user is now using, and
    // the session's channel must be one of its channels
    sessionData.activeUserId = userInfo.id;
    sessionData.activeChannelId = activeChannelId;

    await this.setSessionData(sessionData);

    // One after the other: each reads the session, changes it and writes it
    // back, so in parallel the later write dropped the earlier one's changes
    await this.loadUserChannels(userInfo.id);
    await this.loadUserProfile(userInfo.id);
  }

  /**
   * Remove an account from the session
   */
  static async removeAccount(userId: string): Promise<boolean> {
    const sessionData = await this.getSessionData();
    if (!sessionData) return true;

    const cookieStore = await cookies();
    const removed = ownAccount(sessionData.accounts, userId);
    const allForUser = readAllRevocableAccounts(cookieStore).filter((a) => a.userId === userId);
    const toRevoke = allForUser.length > 0 ? allForUser : (removed ? [removed] : []);
    if (toRevoke.length > 0) {
      if ((await revokeTokensOnSignOut(toRevoke)) === false) {
        return false;
      }
    }
    forgetRotations(userId);
    if (removed) delete sessionData.accounts[userId];

    // If removed account was active, switch to the most recently active remaining one
    // so removing this account does not need to write any other account's cookies.
    if (sessionData.activeUserId === userId) {
      const remainingUserIds = Object.keys(sessionData.accounts);
      if (remainingUserIds.length > 0) {
        const nextActive = mostRecentAccountId(cookieStore, remainingUserIds);
        sessionData.activeUserId = nextActive;
        sessionData.activeChannelId = sessionData.accounts[nextActive].activeChannelId;
      } else {
        // No accounts left, clear session
        await this.setSessionData(null);
        return true;
      }
    }

    await this.setSessionData(sessionData);
    return true;
  }

  /**
   * Switch to a different user account
   */
  static async setActiveAccount(userId: string): Promise<void> {
    const sessionData = await this.getSessionData();
    const targetAccount = sessionData ? ownAccount(sessionData.accounts, userId) : null;
    if (!sessionData || !targetAccount) {
      throw new Error('Account not found');
    }
    // Revoked accounts are already gone from sessionData; one whose revocation
    // cannot be checked now (KV unavailable) stays stored but is not switched to
    if (!(await this.tokenIsLive(targetAccount, sessionData))) {
      throw new Error('Account not available');
    }

    sessionData.activeUserId = userId;

    // The account comes back as the person left it: their own profile, or the channel they acted as.
    // Whether they may still use that channel is settled by loadUserChannels, never guessed here
    sessionData.activeChannelId = targetAccount.activeChannelId;

    targetAccount.lastActivity = Date.now();

    await this.setSessionData(sessionData);

    // Refresh profile in background to ensure latest data
    this.loadUserProfile(userId).catch(err =>
      logger.error('[SessionManager] Background profile refresh failed on account switch:', err)
    );
  }

  /**
   * Set the active channel for the current user
   */
  static async setActiveChannel(channelId: string | null): Promise<void> {
    const sessionData = await this.getSessionData();
    if (!sessionData) {
      throw new Error('No active session');
    }

    const activeAccount = sessionData.accounts[sessionData.activeUserId];
    if (!activeAccount) {
      throw new Error('Active account not found');
    }

    // The channel must be one the account owns or holds a role on, per the
    // live list (the cache may not hold it, or may be stale after a revoke)
    let chosen: SessionChannel | undefined;
    if (channelId) {
      const live = await this.fetchAccessibleChannels(activeAccount, channelId);
      const target = live?.channels.find(c => c.id === channelId);
      if (!live || !target) {
        throw new Error('Channel is not available to this account');
      }
      chosen = toSessionChannel(target);
      activeAccount.channels = cacheChannels(live.channels.map(toSessionChannel), activeAccount.userId, channelId);
    }

    activeAccount.choice = { channelId, ...(chosen ? { channel: chosen } : {}) };
    delete activeAccount.lostChannel;
    activeAccount.activeChannelId = channelId;
    sessionData.activeChannelId = channelId;
    activeAccount.lastActivity = Date.now();

    await this.setSessionData(sessionData);
  }

  /**
   * Get the active session context
   */
  static async getActiveSession(): Promise<SessionContext | null> {
    return this.resolveActiveSession();
  }

  private static async resolveActiveSession(
    checkedAccount?: Pick<UserSession, 'userId' | 'accessToken'>,
  ): Promise<SessionContext | null> {
    const sessionData = await this.getSessionData();
    if (!sessionData) return null;

    const activeAccount = sessionData.accounts[sessionData.activeUserId];
    if (!activeAccount) return null;

    // The account's sign-in ended (refresh token rejected): signed out, so its
    // dead token is never sent. Signing in again replaces the account.
    if (activeAccount.needsSignIn) {
      logger.debug('[SessionManager.getActiveSession] Active account needs to sign in again', {
        userId: activeAccount.userId,
      });
      return null;
    }

    // Revoked sign-in (single sign-out, sign-out-all, account deletion, password reset, suspend: #437, #762)
    const alreadyChecked = checkedAccount && checkedAccount.userId === activeAccount.userId
      && checkedAccount.accessToken === activeAccount.accessToken;
    if (!alreadyChecked && (await this.accountStatus(sessionData, sessionData.activeUserId, activeAccount)) === 'revoked') {
      logger.debug('[SessionManager.getActiveSession] Active account token revoked', {
        userId: activeAccount.userId,
      });
      return null;
    }

    logger.trace('[SessionManager.getActiveSession] Before filter', {
      userId: activeAccount.userId,
      activeChannelId: sessionData.activeChannelId,
      accountActiveChannelId: activeAccount.activeChannelId,
      channelIds: activeAccount.channels.map(c => c.id),
    });

    // IMPORTANT: Filter out channels that don't belong to their respective users for ALL accounts
    // This can happen if old session data has stale channels from before fixes
    let sessionNeedsUpdate = false;

    Object.values(sessionData.accounts).forEach(account => {
      const accountChannels = account.channels.filter(c => isCacheableChannel(c, account.userId));

      if (accountChannels.length !== account.channels.length) {
        logger.debug('[SessionManager] Cleaning channels for user:', {
          userId: account.userId,
          email: account.email,
          before: account.channels.length,
          after: accountChannels.length,
          removed: account.channels.filter(c => c.userId !== account.userId).map(c => c.name),
        });
        account.channels = accountChannels;
        sessionNeedsUpdate = true;
      }
    });

    // The account's own choice decides; the session-level copy only mirrors it
    if (sessionData.activeChannelId !== activeAccount.activeChannelId) {
      sessionData.activeChannelId = activeAccount.activeChannelId;
      sessionNeedsUpdate = true;
    }

    // Find active channel - MUST belong to active user
    const activeChannel = activeAccount.channels.find(
      c => c.id === sessionData.activeChannelId
    );

    // If activeChannelId doesn't match any channel for this user, clear it
    if (sessionData.activeChannelId && !activeChannel) {
      logger.debug('[SessionManager] Active channel ID does not belong to current user, clearing it');
      sessionData.activeChannelId = null;
      activeAccount.activeChannelId = null;
      sessionNeedsUpdate = true;
    }

    // Save updated session data if we made changes
    if (sessionNeedsUpdate) {
      await this.persistIfWritable(sessionData);
    }

    logger.trace('[SessionManager.getActiveSession] After filter', {
      userId: activeAccount.userId,
      activeChannelId: sessionData.activeChannelId,
      channelsCount: activeAccount.channels.length,
    });

    // Build account info for all accounts
    // IMPORTANT: Filter channels for each account to ensure counts are accurate
    const availableAccounts: AccountInfo[] = Object.values(sessionData.accounts).map(account => {
      // Owned channels in the cache (the switcher's count is the account's own channels)
      const accountChannels = account.channels.filter(c => c.userId === account.userId);

      return {
        userId: account.userId,
        email: account.email,
        displayName: account.displayName,
        avatarUrl: account.avatarUrl,
        isActive: account.userId === sessionData.activeUserId,
        channelsCount: accountChannels.length,
        ...(account.needsSignIn ? { needsSignIn: true } : {}),
      };
    });

    return {
      userId: activeAccount.userId,
      accessToken: activeAccount.accessToken,
      refreshToken: activeAccount.refreshToken,
      expiresAt: activeAccount.expiresAt,
      email: activeAccount.email,
      displayName: activeAccount.displayName,
      avatarUrl: activeAccount.avatarUrl,
      channelId: activeChannel?.id,
      channelName: activeChannel?.name,
      channel: activeChannel,
      ...(activeAccount.lostChannel ? { lostChannel: activeAccount.lostChannel } : {}),
      ...(isUndecided(activeAccount) ? { undecided: true } : {}),
      availableAccounts,
      availableChannels: activeAccount.channels,
    };
  }

  /**
   * Get all sessions
   */
  static async getAllSessions(): Promise<AccountInfo[]> {
    const sessionData = await this.getSessionData();
    if (!sessionData) return [];

    return Object.values(sessionData.accounts).map(account => {
      // Filter channels to only those belonging to this account (same as getActiveSession)
      const accountChannels = account.channels.filter(c => c.userId === account.userId);

      return {
        userId: account.userId,
        email: account.email,
        displayName: account.displayName,
        avatarUrl: account.avatarUrl,
        isActive: account.userId === sessionData.activeUserId,
        channelsCount: accountChannels.length,
        ...(account.needsSignIn ? { needsSignIn: true } : {}),
      };
    });
  }

  /**
   * Get session for a specific user
   */
  static async getSessionForUser(userId: string): Promise<UserSession | null> {
    const sessionData = await this.getSessionData();
    if (!sessionData) return null;

    return ownAccount(sessionData.accounts, userId);
  }

  /**
   * The channels an account owns or holds a channel role on, live from
   * GET /api/channels/access (with that account's token), or null when the
   * API could not be reached. `confirmId` asks about one channel by itself:
   * `confirmed` is false only when the API read that channel's own record and
   * the account has no access to it (undefined: not answered).
   */
  private static async fetchAccessibleChannels(
    account: UserSession,
    confirmId?: string | null,
  ): Promise<{ channels: AccessibleChannel[]; confirmed?: boolean } | null> {
    // Never send a signed-out account's token (it may have been read before the
    // sign-out), nor one whose revocation could not be checked
    if (!(await this.tokenIsLive(account))) return null;
    // Imported dynamically to avoid a circular dependency
    const { apiRequestServer, buildApiUrl } = await import('../api/api-client');
    const response = await apiRequestServer<{ success?: boolean; data?: AccessibleChannel[]; confirmed?: { id?: string; access?: boolean } }>(
      {
        method: 'GET',
        url: buildApiUrl(`/api/channels/access${confirmId ? `?confirm=${encodeURIComponent(confirmId)}` : ''}`),
        functionName: 'SessionManager.fetchAccessibleChannels',
      },
      async () => ({
        userId: account.userId,
        accessToken: account.accessToken, // This account's token, not the active one's
      }),
      false, // The token is provided explicitly
    );
    if (!Array.isArray(response?.data)) return null;
    const answered = confirmId && response.confirmed?.id === confirmId && typeof response.confirmed.access === 'boolean';
    return { channels: response.data, ...(answered ? { confirmed: response.confirmed!.access } : {}) };
  }

  /**
   * Refresh an account's first-paint channel cache from the live list (at
   * sign-in, after creating a channel, or when the menu's live list differs
   * from the cache). The person's choice, own profile included, is never
   * changed here, with two exceptions: an account that has never had a choice
   * starts on its main channel, and a channel the API confirms the account can
   * no longer use gives way to the own profile (`lostChannel` tells the person).
   */
  static async loadUserChannels(userId: string): Promise<SessionChannel[]> {
    const sessionData = await this.getSessionData();
    const account = sessionData ? ownAccount(sessionData.accounts, userId) : null;
    if (!sessionData || !account) {
      throw new Error('User session not found');
    }

    try {
      const live = await this.fetchAccessibleChannels(account, account.activeChannelId);
      if (live) {
        const channels = live.channels.map(toSessionChannel);

        const undecided = isUndecided(account);
        const activeId = account.activeChannelId;
        const active = activeId ? channels.find(c => c.id === activeId) : undefined;
        if (activeId && !active) {
          const known = account.channels.find(c => c.id === activeId);
          if (live.confirmed === false) {
            logger.info('[SessionManager] Access to the active channel ended; acting as the own profile', { userId, channelId: activeId });
            account.lostChannel = { id: activeId, name: known?.name ?? '', ...(known?.nameLocalized ? { nameLocalized: known.nameLocalized } : {}) };
            account.activeChannelId = null;
          } else if (known) {
            // One list without it proves nothing (a list being rebuilt, or cut short)
            channels.unshift(known);
          }
        }
        if (undecided && channels.length > 0) {
          // Default: the main owned channel, then any owned one, then the first managed one
          const owned = channels.filter(c => c.role === 'owner' || c.userId === userId);
          const preferred = owned.find(c => c.isMain) || owned[0] || channels[0];
          account.activeChannelId = preferred.id;
        }
        if (sessionData.activeUserId === userId) {
          sessionData.activeChannelId = account.activeChannelId;
        }
        account.channels = cacheChannels(channels, userId, account.activeChannelId);

        await this.setSessionData(sessionData);
        return channels;
      }
      logger.warn('[SessionManager] Channel list unavailable; keeping the cached channels', { userId });
    } catch (error) {
      logger.error('[SessionManager] Failed to load channels:', error);
    }

    return [];
  }

  /**
   * Load profile for a user and update displayName
   */
  static async loadUserProfile(userId: string): Promise<void> {
    const sessionData = await this.getSessionData();
    const account = sessionData ? ownAccount(sessionData.accounts, userId) : null;
    if (!sessionData || !account) {
      logger.error('[SessionManager] User session not found for profile load');
      return;
    }

    // Never send a signed-out account's token (it may have been read before the
    // sign-out), nor one whose revocation could not be checked
    if (!(await this.tokenIsLive(account, sessionData))) return;

    try {
      // Import dynamically to avoid circular dependency
      const { apiRequestServer, buildApiUrl } = await import('../api/api-client');

      // Fetch user's profile directly from API
      // Note: profiles API only exports getProfileCurrent() which uses auth context
      // We need to fetch by specific userId, so we call the API directly
      const profile = await apiRequestServer<unknown>(
        {
          method: 'GET',
          url: buildApiUrl('/api/profile'),
          functionName: 'SessionManager.loadUserProfile',
          // No profile yet: a first sign-in
          expectedStatuses: [404]
        },
        async () => ({
          userId: account.userId,
          accessToken: account.accessToken,
        }),
        true // require auth
      );

      if (profile) {
        // Update displayName and avatarUrl from profile
        // Handle different response formats (direct profile object or wrapped)
        const profileResponse = profile as Record<string, unknown>;
        const profileData = ('profile' in profileResponse ? profileResponse.profile : profileResponse) as Record<string, unknown>;

        // Display name, else first + last; the email only as the last resort
        account.displayName = userDisplayName(profileData as Parameters<typeof userDisplayName>[0], undefined, (profileData.email as string) || account.email);
        account.avatarUrl = profileData.avatarUrl as string | undefined;
        await this.setSessionData(sessionData);
        logger.debug('[SessionManager] Updated profile for user', {
          userId,
          displayName: account.displayName,
          hasAvatar: !!account.avatarUrl
        });
      }
    } catch (error) {
      logger.error('[SessionManager] Failed to load profile:', error);
      // Keep using email as displayName fallback
    }
  }

  /**
   * Refresh one account's tokens within `refreshAheadMs` of expiry (or always,
   * with `force`) and save them. Safe to call from anywhere:
   * - in a Server Component render (read-only cookies) it does nothing, since
   *   a rotated refresh token that cannot be saved would be lost;
   * - concurrent calls share one /token request (token-refresh.ts);
   * - on `invalid_grant` it adopts a newer pair another request stored, and
   *   only otherwise marks the account `needsSignIn`.
   *
   * `staleAccessToken`: the token an API just answered 401 for. When the
   * session already holds a different, fresh token, that one is used without
   * refreshing again.
   */
  static async refreshAccount(
    userId: string,
    options: { force?: boolean; staleAccessToken?: string; refreshAheadMs?: number } = {},
  ): Promise<{ result: RefreshAccountResult; account: UserSession | null }> {
    const sessionData = await this.getSessionData();
    const account = sessionData ? ownAccount(sessionData.accounts, userId) : null;
    if (!sessionData || !account) return { result: 'missing', account: null };
    if (account.needsSignIn) return { result: 'needs-sign-in', account };
    const checkedToken = account.accessToken;
    if ((await this.accountStatus(sessionData, userId, account)) === 'revoked') {
      // Signed out (KV revocation). Marked for this request only, never saved:
      // the cookie this request read can be older than the browser's. A request
      // that was in flight while the user signed out of this account would
      // write it back (with the old active account) and undo the sign-out.
      // Every read checks the revocation list again, so nothing is lost.
      account.needsSignIn = true;
      return { result: 'needs-sign-in', account };
    }

    const alreadyRenewed = options.staleAccessToken !== undefined && account.accessToken !== options.staleAccessToken;
    if (!shouldRefresh(account, Date.now(), options.refreshAheadMs) && (!options.force || alreadyRenewed)) {
      return { result: 'fresh', account };
    }

    if (!(await this.canWriteCookies())) {
      logger.debug('[SessionManager.refreshAccount] Read-only cookies here; not refreshing', { userId });
      return { result: 'read-only', account };
    }

    let failureReason: string | undefined;
    const result = await refreshAccountInSession(sessionData, userId, {
      reread: () => this.readStoredSession(),
      onTemporaryFailure: (reason) => {
        failureReason = reason;
      },
    });

    if (result === 'refreshed') {
      account.lastActivity = Date.now();
      await this.setSessionData(sessionData);
      logger.debug('[SessionManager.refreshAccount] Tokens refreshed', { userId, expiresAt: account.expiresAt });
    } else if (result === 'needs-sign-in') {
      await this.setSessionData(sessionData);
      logger.warn('[SessionManager.refreshAccount] Refresh token rejected; account needs to sign in again', { userId });
    } else if (result === 'failed') {
      logger.warn('[SessionManager.refreshAccount] Token refresh failed temporarily; keeping current token', { userId, reason: failureReason });
    }

    // A refresh or concurrent rotation can replace the token checked above, and
    // the account can be signed out meanwhile: check every generation again
    if (!account.needsSignIn && (await this.accountStatus(sessionData, userId, account, [checkedToken])) === 'revoked') {
      account.needsSignIn = true;
      await this.persistIfWritable(sessionData);
      return { result: 'needs-sign-in', account };
    }

    return { result, account };
  }

  /**
   * Refresh the active account when its token expires soon, then return the
   * active session (null when signed out or the sign-in ended). For Route
   * Handlers, which the middleware does not run for.
   */
  static async ensureFreshActiveSession(options: { refreshAheadMs?: number } = {}): Promise<SessionContext | null> {
    const sessionData = await this.getSessionData();
    if (!sessionData?.accounts[sessionData.activeUserId]) return this.resolveActiveSession();
    const { result, account } = await this.refreshAccount(sessionData.activeUserId, { refreshAheadMs: options.refreshAheadMs });
    if (result === 'needs-sign-in') return null;
    return this.resolveActiveSession(account ?? undefined);
  }

  /**
   * After an API answered 401 for `staleAccessToken`: refresh (once) and
   * return the access token to retry with, or null when there is none.
   * Without `userId`, the account holding that token (else the active one).
   */
  static async refreshAfterUnauthorized(userId: string | undefined, staleAccessToken: string): Promise<string | null> {
    let targetUserId = userId;
    if (!targetUserId) {
      const sessionData = await this.getSessionData();
      if (!sessionData) return null;
      targetUserId = Object.values(sessionData.accounts).find(a => a.accessToken === staleAccessToken)?.userId
        ?? sessionData.activeUserId;
    }
    const { result, account } = await this.refreshAccount(targetUserId, { force: true, staleAccessToken });
    if ((result === 'refreshed' || result === 'fresh') && account && !account.needsSignIn && account.accessToken !== staleAccessToken
      && await this.mayForward(account.userId, account.accessToken, [staleAccessToken])) {
      return account.accessToken;
    }
    return null;
  }

  /**
   * Refresh token for a specific user when it expires soon.
   * True when the account holds a usable token afterwards.
   */
  static async refreshTokenForUser(userId: string): Promise<boolean> {
    try {
      const { result } = await this.refreshAccount(userId);
      return result === 'refreshed' || result === 'fresh' || result === 'read-only' || result === 'failed';
    } catch (error) {
      logger.error(`[SessionManager] Token refresh failed for user ${userId}:`, error);
      return false;
    }
  }

  /**
   * The user's access token, refreshed first when it expires soon; null when
   * the account is gone or must sign in again.
   */
  static async getValidAccessToken(userId: string): Promise<string | null> {
    try {
      const { result, account } = await this.refreshAccount(userId);
      if (result === 'needs-sign-in' || !account || account.needsSignIn) return null;
      if (!(await this.mayForward(account.userId, account.accessToken))) return null;
      return account.accessToken;
    } catch (error) {
      logger.error('[SessionManager.getValidAccessToken] Failed', { userId, error });
      return null;
    }
  }

  /**
   * Refresh tokens for all accounts
   */
  static async refreshAllTokens(): Promise<void> {
    const sessionData = await this.getSessionData();
    if (!sessionData) return;

    // One after the other: each saves the whole cookie
    for (const userId of Object.keys(sessionData.accounts)) {
      await this.refreshTokenForUser(userId);
    }
  }

  /**
   * Cleanup expired sessions (30 days of inactivity)
   */
  static async cleanupExpiredSessions(): Promise<void> {
    const sessionData = await this.getSessionData();
    if (!sessionData) return;

    const thirtyDaysAgo = Date.now() - (30 * 24 * 60 * 60 * 1000);
    let hasChanges = false;

    Object.entries(sessionData.accounts).forEach(([userId, account]) => {
      if (account.lastActivity < thirtyDaysAgo) {
        delete sessionData.accounts[userId];
        hasChanges = true;

        // Update active user if needed
        if (sessionData.activeUserId === userId) {
          const remainingUserIds = Object.keys(sessionData.accounts);
          if (remainingUserIds.length > 0) {
            sessionData.activeUserId = remainingUserIds[0];
            sessionData.activeChannelId = sessionData.accounts[remainingUserIds[0]].activeChannelId;
          }
        }
      }
    });

    if (hasChanges) {
      if (Object.keys(sessionData.accounts).length === 0) {
        await this.setSessionData(null);
      } else {
        await this.setSessionData(sessionData);
      }
    }
  }

  /**
   * Clear all sessions (logout all accounts)
   */
  static async clearAllSessions(): Promise<boolean> {
    const cookieStore = await cookies();
    const allStored = readAllRevocableAccounts(cookieStore);
    const sessionData = await this.getSessionData();
    const toRevoke = allStored.length > 0 ? allStored : (sessionData ? Object.values(sessionData.accounts) : []);
    if (toRevoke.length > 0) {
      if ((await revokeTokensOnSignOut(toRevoke)) === false) {
        return false;
      }
      for (const account of toRevoke) if (account.userId) forgetRotations(account.userId);
    }
    await this.setSessionData(null);
    return true;
  }
}
