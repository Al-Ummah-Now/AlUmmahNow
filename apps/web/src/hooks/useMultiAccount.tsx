/**
 * React Hook for Multi-Account and Multi-Channel Management
 *
 * This hook provides client-side access to multi-account functionality
 * and manages the state for account/channel switching.
 */

'use client';

import { useState, useEffect, useCallback, useContext, ReactNode, useRef, useMemo } from 'react';
import { MultiAccountContext } from './multiAccountContext';
import { useRouter } from 'next/navigation';
import {
  addUserAccount,
  switchUserAccount,
  removeUserAccount,
  switchChannel,
  reloadActiveProfile,
  createChannelForActiveUserResult,
  logoutCurrentAccount,
  logoutAllAccounts,
} from '@/lib/actions/multi-account';
import { clearClientAuthToken } from '@/lib/auth/client-token';
import { invalidateProfile } from '@/lib/api/profile-cache';
import { stopWebPushOnSignOut } from '@/lib/push/web-push';
import { CREATOR_ERROR_CODES, type AccessibleChannel, type Channel, type ChannelCreateRequest, type ChannelRole } from '@al-ummah/shared-types';
import { markCreatorTermsRequired } from '@/hooks/useCreatorAccess';
import { ChannelAccessError, fetchChannelAccess } from '@/lib/channels/access';
import { cacheChannels, toSessionChannel } from '@/lib/channels/session-cache';
import { sameChannelList } from '@/lib/channels/menu';
import { readSessionInfo, refreshSessionChannels } from '@/lib/channels/session-refresh';
import { logger } from '@/lib/logger-client';
import { useLanguage } from '@/hooks/useLanguage';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { getAuthUrl } from '@/lib/runtime-config';
import {
  decideAfterSignOut,
  decideFollow,
  fetchAuthAccounts,
  mergeAccounts,
  removeAuthAccount,
  switchAuthAccount,
  switchPlan,
  type AuthAccount,
} from '@/lib/auth/auth-accounts';
import { PROBE_FLAG, loginRoutePath, probeOutcome, shouldProbe } from '@/lib/auth/silent-sign-in';
import { lastAuthActive, onActingAsChanged, readActingAs, rememberActingAs, rememberAuthActive } from '@/lib/auth/acting-as';
import { CHANNEL_ACCESS_CHANGED_EVENT } from '@/lib/notifications/channel-access';

// Types
interface ChannelInfo {
  id: string;
  userId: string;  // Owner of the channel - needed for filtering by account
  name: string;
  nameLocalized?: Record<string, string>; // Multi-language channel names
  avatarUrl?: string;
  /** Unique @handle, when the channel has one */
  handle?: string;
  isMain: boolean;
  /** The account's channel role: owner, or a role it was given (admin, editor, moderator) */
  role?: ChannelRole;
  isSuspended?: boolean;
  suspension?: { at: string; reason?: string };
}

/** The live list's entries as the menu holds them. */
function toChannelInfo(channel: AccessibleChannel): ChannelInfo {
  return {
    id: channel.id,
    userId: channel.userId,
    name: channel.name,
    ...(channel.nameLocalized ? { nameLocalized: channel.nameLocalized } : {}),
    ...(channel.avatarUrl ? { avatarUrl: channel.avatarUrl } : {}),
    ...(channel.handle ? { handle: channel.handle } : {}),
    isMain: channel.isMain,
    role: channel.role,
    ...(channel.isSuspended ? { isSuspended: true, suspension: channel.suspension } : {}),
  };
}

/** Live channel list refreshes on focus are at most this frequent. */
const LIVE_REFRESH_MIN_MS = 10_000;

interface UserInfo {
  id: string;
  email: string;
  displayName: string;
  avatarUrl?: string;
  /** The channel acted as; null for the own profile */
  channel: ChannelInfo | null;
  channels: ChannelInfo[];
  /** The channel acted as until the access to it ended */
  lostChannel?: { id: string; name: string; nameLocalized?: Record<string, string> };
}

interface AccountInfo {
  userId: string;
  email: string;
  displayName: string;
  avatarUrl?: string;
  isActive: boolean;
  channelsCount: number;
  /** Its sign-in ended: it cannot be used until the person signs in to it again */
  needsSignIn?: boolean;
  /** False for an account signed in to the browser (auth server) but not to this site yet. */
  hasLocalSession?: boolean;
}

export interface MultiAccountContextValue {
  // State
  user: UserInfo | null;
  accounts: AccountInfo[];
  loading: boolean;
  error: string | null;
  /** The account in use until its sign-in ended elsewhere; another one is in use now */
  lostAccount?: { name: string } | null;

  // Actions
  dismissLostAccount?: () => void;
  addAccount: () => Promise<void>;
  switchAccount: (userId: string) => Promise<void>;
  removeAccount: (userId: string) => Promise<boolean>;
  /** False when the switch failed (the error is set) */
  switchToChannel: (channelId: string | null) => Promise<boolean>;
  createChannel: (data: ChannelCreateRequest, options?: { onTermsRequired?: () => void }) => Promise<Channel | null>;
  /** True while a channel creation request is in flight */
  creatingChannel: boolean;
  reloadChannels: () => Promise<void>;
  /** Re-read the active profile (name, avatar) into the session */
  reloadProfile: () => Promise<void>;
  logout: () => Promise<boolean>;
  logoutAll: (skipConfirmation?: boolean) => Promise<boolean>;
  refresh: () => Promise<void>;
}

// Context: in its own module (multiAccountContext.ts), for components that only read it

/** The page's locale: the first path segment (/ar/...), en otherwise. */
function currentLocale(): 'en' | 'ar' {
  return window.location.pathname.split('/')[1] === 'ar' ? 'ar' : 'en';
}

function currentPath(): string {
  return `${window.location.pathname}${window.location.search}`;
}

/** sessionStorage that never throws (private mode, blocked storage). */
const tabStorage = {
  has(key: string): boolean {
    try {
      return window.sessionStorage.getItem(key) !== null;
    } catch {
      return false;
    }
  },
  set(key: string): void {
    try {
      window.sessionStorage.setItem(key, String(Date.now()));
    } catch {
      // ignore
    }
  },
};

const followKey = (userId: string) => `aun_auth_follow_${userId}`;

/**
 * Sign in silently (prompt=none) as the auth server's active account and come
 * back to this page. The callback returns here anonymous if the auth server
 * has no session, without an error page.
 */
function silentSignIn(): void {
  window.location.assign(loginRoutePath(currentPath(), currentLocale(), 'none'));
}

/**
 * Provider component for multi-account context
 */
export function MultiAccountProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const { t, lang } = useLanguage();
  const { confirm, dialog: confirmDialog } = useConfirm();
  const [user, setUser] = useState<UserInfo | null>(null);
  // This site's own sessions (tokens held here) and the browser's accounts on
  // the auth server; the switcher shows both, merged
  const [localAccounts, setAccounts] = useState<Omit<AccountInfo, 'hasLocalSession'>[]>([]);
  const [authAccounts, setAuthAccounts] = useState<AuthAccount[] | null>(null);
  const accounts: AccountInfo[] = useMemo(() => mergeAccounts(localAccounts, authAccounts), [localAccounts, authAccounts]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // The session load running now, and one more queued behind it
  const loadInFlightRef = useRef<Promise<void> | null>(null);
  const reloadQueuedRef = useRef<Promise<void> | null>(null);
  const mountedRef = useRef(true);
  const [lostAccount, setLostAccount] = useState<{ name: string } | null>(null);
  const dismissLostAccount = useCallback(() => setLostAccount(null), []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // The cookie's first-paint channel cache, and the last live list (GET /api/channels/access)
  const cookieChannelsRef = useRef<ChannelInfo[]>([]);
  const liveRef = useRef<{ userId: string; channels: ChannelInfo[] } | null>(null);
  const userRef = useRef<UserInfo | null>(null);
  useEffect(() => {
    userRef.current = user;
  }, [user]);

  /**
   * Show a session's user: its cookie cache paints first, and a live list
   * already loaded for the same account is kept (no flicker back to the cache).
   * Only for an answer about the session, never for a failure to read it: the other tabs follow.
   */
  const applySessionUser = useCallback((next: UserInfo | null) => {
    if (!next) {
      liveRef.current = null;
      cookieChannelsRef.current = [];
      userRef.current = null;
      setUser(null);
      rememberActingAs(null);
      return;
    }
    cookieChannelsRef.current = next.channels;
    const live = liveRef.current?.userId === next.id ? liveRef.current.channels : null;
    const shown = live
      ? { ...next, channels: live, channel: next.channel ? (live.find((c) => c.id === next.channel!.id) ?? next.channel) : null }
      : next;
    // What the page fetched as another account is not this one's
    if (userRef.current && userRef.current.id !== next.id) {
      clearClientAuthToken();
      invalidateProfile();
    }
    userRef.current = shown;
    setUser(shown);
    rememberActingAs({ userId: next.id, channelId: next.channel?.id ?? null, name: next.displayName || next.email });
  }, []);

  const liveInFlight = useRef<AbortController | null>(null);
  const lastLiveAt = useRef(0);
  /** loadSessionData, for refreshLiveChannels (defined before it) */
  const loadSessionRef = useRef<(() => Promise<void>) | null>(null);
  const lastResyncAt = useRef(0);

  /**
   * Load the live channel list (owned + channels with a role) straight from
   * api-videos. Rewrites the cookie cache only when it no longer matches
   * (a channel created, deleted, renamed, a role granted, changed or revoked),
   * and lets the server settle an active channel the list misses: only a
   * confirmed loss of access changes who the page acts as. A failure keeps
   * the cached list; it is reported, never shown raw.
   */
  const refreshLiveChannels = useCallback(async (force = false): Promise<void> => {
    const current = userRef.current;
    if (!current) return;
    if (!force && Date.now() - lastLiveAt.current < LIVE_REFRESH_MIN_MS) return;
    lastLiveAt.current = Date.now();
    liveInFlight.current?.abort();
    const controller = new AbortController();
    liveInFlight.current = controller;
    try {
      const live = await fetchChannelAccess(current.id, controller.signal);
      if (controller.signal.aborted || !mountedRef.current || userRef.current?.id !== current.id) return;
      const channels = live.map(toChannelInfo);
      liveRef.current = { userId: current.id, channels };
      const activeId = userRef.current?.channel?.id ?? null;
      const activeMissing = !!activeId && !channels.some((c) => c.id === activeId);
      setUser((u) => {
        if (!u || u.id !== current.id) return u;
        const next = { ...u, channels, channel: u.channel ? (channels.find((c) => c.id === u.channel!.id) ?? u.channel) : null };
        userRef.current = next;
        return next;
      });

      const expectedCache = cacheChannels(live.map(toSessionChannel), current.id, activeId);
      const cached = cacheChannels(cookieChannelsRef.current.map((c) => toSessionChannel(c as unknown as Channel)), current.id, activeId);
      if (activeMissing || !sameChannelList(expectedCache, cached)) {
        logger.debug('[MultiAccountProvider] Channel list changed; updating the session cache', { activeMissing, channels: channels.length });
        const sessionInfo = await refreshSessionChannels();
        if (sessionInfo && mountedRef.current) {
          applySessionUser(sessionInfo.user);
          setAccounts(sessionInfo.accounts);
        }
        // The access to the channel the page acted as has ended
        if (sessionInfo && activeId && (sessionInfo.user.channel?.id ?? null) !== activeId) router.refresh();
      }
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') return;
      // The session is another account's now (switched or signed in another tab): this page still
      // shows the old one, so it loads the session again (at most once a minute), not an error
      if (err instanceof ChannelAccessError && err.reason === 'account-mismatch') {
        if (Date.now() - lastResyncAt.current >= 60_000) {
          lastResyncAt.current = Date.now();
          logger.info('[MultiAccountProvider] The session changed account elsewhere; loading it again');
          void loadSessionRef.current?.();
        }
        return;
      }
      // Already reported (lib/channels/report.ts); the cached list stays
      if (!(err instanceof ChannelAccessError)) logger.error('[MultiAccountProvider] Live channel list failed:', err);
    } finally {
      if (liveInFlight.current === controller) liveInFlight.current = null;
    }
    // router is stable from useRouter()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applySessionUser]);

  // Load the session data. A call made while a load runs gets one more load
  // after it (shared by every such call), never nothing: the running load may
  // have read the session before the caller changed it (a channel or account
  // switch right after the page loaded), and skipping left the menu showing
  // the previous channel or account until the next full reload.
  const loadSessionData = useCallback((): Promise<void> => {
    if (loadInFlightRef.current) {
      if (!reloadQueuedRef.current) {
        logger.debug('[MultiAccountProvider] Already loading, loading again after it');
        reloadQueuedRef.current = loadInFlightRef.current.then(() => {
          reloadQueuedRef.current = null;
          return loadSessionData();
        });
      }
      return reloadQueuedRef.current;
    }
    const run = runSessionLoad().finally(() => {
      loadInFlightRef.current = null;
    });
    loadInFlightRef.current = run;
    return run;

    async function runSessionLoad() {
      try {
        if (mountedRef.current) {
          setLoading(true);
          setError(null);
        }

        logger.debug('[MultiAccountProvider] Fetching session info...');
        const authOrigin = getAuthUrl();
        const sessionInfo = await readSessionInfo();
        logger.debug('[MultiAccountProvider] Session info received:', sessionInfo ? 'Has data' : 'No data');

        if (!mountedRef.current) {
          logger.debug('[MultiAccountProvider] Component unmounted, aborting');
          return;
        }

        if (!sessionInfo) {
          // Client probe: signed in on another app (CMS, profile, ...)? Then sign
          // in here too, silently. Once per tab, never on a loop.
          if (shouldProbe({ hasAppSession: false, flagSet: tabStorage.has(PROBE_FLAG), pathname: window.location.pathname, authOrigin })) {
            tabStorage.set(PROBE_FLAG);
            // Anonymous visitors ask the auth server once per tab, no more
            if (probeOutcome(await fetchAuthAccounts(authOrigin)) === 'sign-in') {
              logger.debug('[MultiAccountProvider] Signed in on the auth server, signing in here silently');
              silentSignIn();
              return;
            }
          }
          setAuthAccounts(null);
        } else {
          const browserAccounts = await fetchAuthAccounts(authOrigin);
          if (!mountedRef.current) return;
          setAuthAccounts(browserAccounts);

          // Follow an account switch made in another app
          const follow = decideFollow({
            authAccounts: browserAccounts,
            localActiveUserId: sessionInfo.user?.id ?? null,
            localUserIds: sessionInfo.accounts.map((a) => a.userId),
            // Only a switch made since this site last looked: an account that was already active there
            // is not a new choice, and following it in every new tab undid the switch made here
            alreadyFollowed: (id) => {
              const seen = lastAuthActive();
              return seen === undefined ? tabStorage.has(followKey(id)) : seen === id;
            },
          });
          const authActive = browserAccounts?.find((a) => a.isActive)?.userId;
          if (authActive) rememberAuthActive(authActive);
          if (follow.kind !== 'none') {
            tabStorage.set(followKey(follow.userId));
            logger.debug('[MultiAccountProvider] Following the active account of the auth server', { how: follow.kind });
            if (follow.kind === 'silent-sign-in') {
              silentSignIn();
              return;
            }
            await switchUserAccount(follow.userId, window.location.pathname);
            clearClientAuthToken();
            const switched = await readSessionInfo();
            if (switched && mountedRef.current) {
              applySessionUser(switched.user);
              setAccounts(switched.accounts);
              router.refresh();
              return;
            }
          }
        }

        if (sessionInfo) {
          // The account last shown is gone without a sign-out here: say which one is in use now
          const before = readActingAs();
          if (before && before.userId !== sessionInfo.user.id && !sessionInfo.accounts.some((a) => a.userId === before.userId && !a.needsSignIn)) {
            setLostAccount({ name: before.name });
          }
          applySessionUser(sessionInfo.user);
          setAccounts(sessionInfo.accounts);
          // The live list replaces the cookie's first-paint cache
          void refreshLiveChannels(true);
          logger.debug('[MultiAccountProvider] Session loaded successfully:', {
          
            email: sessionInfo.user?.email,
            accountsCount: sessionInfo.accounts.length
          });
        } else {
          applySessionUser(null);
          setAccounts([]);
          logger.debug('[MultiAccountProvider] No session found');
        }

        // Dispatch event to notify other components (like CookieSizeMonitor)
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('session-updated'));
        }
      } catch (err) {
        if (!mountedRef.current) return;
        logger.error('[MultiAccountProvider] Failed to load session:', err);
        // Not an answer: whoever the page acts as stays (nobody was shown yet on a first load)
        setError(err instanceof Error ? err.message : 'Failed to load session data');
      } finally {
        if (mountedRef.current) {
          setLoading(false);
        }
        logger.debug('[MultiAccountProvider] Loading complete, loading state set to false');
      }
    }
    // router is stable from useRouter()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applySessionUser, refreshLiveChannels]);

  // A channel moved to or away from this account, or a role changed (notification center)
  useEffect(() => {
    const onAccessChanged = () => { void refreshLiveChannels(true); };
    window.addEventListener(CHANNEL_ACCESS_CHANGED_EVENT, onAccessChanged);
    return () => window.removeEventListener(CHANNEL_ACCESS_CHANGED_EVENT, onAccessChanged);
  }, [refreshLiveChannels]);

  // The live list again when the tab comes back (a role granted or revoked
  // meanwhile, a channel created on another device), throttled
  useEffect(() => {
    const onFocus = () => { void refreshLiveChannels(); };
    const onVisible = () => { if (document.visibilityState === 'visible') void refreshLiveChannels(); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refreshLiveChannels]);

  loadSessionRef.current = loadSessionData;

  // Another tab switched the account or channel, or signed out: this one shows and sends the same
  useEffect(() => onActingAsChanged((now) => {
    const shown = userRef.current;
    if ((now?.userId ?? null) === (shown?.id ?? null) && (now?.channelId ?? null) === (shown?.channel?.id ?? null)) return;
    logger.debug('[MultiAccountProvider] The identity changed in another tab; loading the session again');
    clearClientAuthToken();
    invalidateProfile();
    void loadSessionData().then(() => router.refresh());
    // router is stable from useRouter()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [loadSessionData]);

  // Load data on mount
  useEffect(() => {
    loadSessionData();
  }, [loadSessionData]);

  // Listen for navigation events to detect OAuth callback returns
  useEffect(() => {
    const handleRouteChange = () => {
      logger.debug('[MultiAccountProvider] Route changed, reloading session data');
      loadSessionData();
    };

    // Not on popstate: Back/Forward inside the app never changes the session, and its server
    // actions, dispatched while the router was still applying the popstate, committed the page
    // being left back into history (Studio: Back from Dashboard stayed on Dashboard or went
    // home). A cross-document Back remounts and loads; a page restored from the back/forward
    // cache keeps old state, so that one reloads.
    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) handleRouteChange();
    };
    window.addEventListener('pageshow', handlePageShow);

    // Listen for custom navigation events (for client-side navigation)
    window.addEventListener('session-login', handleRouteChange);

    return () => {
      window.removeEventListener('pageshow', handlePageShow);
      window.removeEventListener('session-login', handleRouteChange);
    };
  }, [loadSessionData]);

  // A link or bookmark from before sign-in stopped adding ?session_updated=true: drop it
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const hasSessionUpdate = params.get('session_updated') === 'true';

    if (!hasSessionUpdate) {
      return;
    }

    logger.debug('[MultiAccountProvider] Session updated parameter detected');

    // Drop the parameter through the router, never history.replaceState: the App Router keeps its
    // own copy of the URL, and the next commit (the refresh below, a server action) wrote the old
    // one back, so the page stayed on ?session_updated=true. The replace also fetches the page
    // again with the new session cookie, which is the refresh the header needs.
    const newUrl = new URL(window.location.href);
    newUrl.searchParams.delete('session_updated');
    logger.debug('[MultiAccountProvider] Replacing the OAuth callback URL and refreshing');
    router.replace(`${newUrl.pathname}${newUrl.search}${newUrl.hash}`, { scroll: false });
  }, [router]);

  // Add a new account
  const addAccount = useCallback(async () => {
    try {
      setError(null);
      await addUserAccount(lang);
      // This will redirect to OAuth flow
    } catch (err) {
      logger.error('[MultiAccountProvider] Failed to add account:', err);
      setError(t.errors.failedToCreate);
    }
  }, [t, lang]);

  // Switch to a different account
  const switchAccount = useCallback(async (userId: string) => {
    try {
      setError(null);
      setLoading(true);

      // The auth server's active account follows, so every other app opens
      // as this account too
      if (await switchAuthAccount(getAuthUrl(), userId)) rememberAuthActive(userId);
      tabStorage.set(followKey(userId));
      setLostAccount(null);

      if (switchPlan(accounts, userId) === 'silent-sign-in') {
        // Signed in to the browser but not to this site yet: get its tokens
        silentSignIn();
        return;
      }

      // Get current pathname to pass to server action for profile check
      const currentPath = window.location.pathname;
      const result = await switchUserAccount(userId, currentPath);
      // The cached access token is the previous account's: API calls from here
      // on (creator access, the Upload button) must use this one's
      clearClientAuthToken();
      // Profiles read as the previous account are read again as this one
      invalidateProfile();

      logger.debug('[MultiAccountProvider] Account switched successfully');
      logger.debug('[MultiAccountProvider] Current path:', currentPath);
      logger.debug('[MultiAccountProvider] Redirect needed?', result.needsRedirect);
      logger.debug('[MultiAccountProvider] Redirect path:', result.redirectPath);

      // Reload session data to get new user/channels
      await loadSessionData();

      if (result.needsRedirect && result.redirectPath) {
        // Navigate to redirect path (e.g., from /profile/create to home if new user has profile)
        logger.debug('[MultiAccountProvider] Navigating to:', result.redirectPath);
        router.push(result.redirectPath);
      } else {
        // Stay on current page but refresh to re-run ProfileGuard and server components
        logger.debug('[MultiAccountProvider] Refreshing current page');
        router.refresh();
      }
    } catch (err) {
      logger.error('[MultiAccountProvider] Failed to switch account:', err);
      setError(t.errors.failedToSwitch);
    } finally {
      setLoading(false);
    }
  }, [accounts, loadSessionData, router, t]);

  // Remove an account
  const removeAccount = useCallback(async (userId: string): Promise<boolean> => {
    try {
      setError(null);

      // Confirm before removing
      const account = accounts.find(a => a.userId === userId);
      if (!account) return true;

      const confirmed = await confirm({
        title: t.confirmDialog.removeAccountTitle,
        description: t.navigation.removeAccountConfirm.replace('{email}', account.email),
        confirmLabel: t.navigation.removeAccount,
        testId: 'remove-account-dialog',
      });

      if (!confirmed) return false;

      if (account.hasLocalSession) {
        const result = await removeUserAccount(userId);
        if (result?.maintenance) {
          setError(t.errors.signOutMaintenance);
          return false;
        }
      }
      // Signs that account out of the browser (every app), not only here
      await removeAuthAccount(getAuthUrl(), userId);
      invalidateProfile();
      // Signed out here on purpose: nothing to report
      if (readActingAs()?.userId === userId) rememberActingAs(null);
      await loadSessionData();

      // Refresh the page to update server components
      router.refresh();
      return true;
    } catch (err) {
      logger.error('[MultiAccountProvider] Failed to remove account:', err);
      setError(t.errors.failedToDelete);
      return false;
    }
  }, [accounts, confirm, loadSessionData, router, t]);

  // Switch to a different channel
  const switchToChannel = useCallback(async (channelId: string | null) => {
    try {
      setError(null);
      setLoading(true);

      await switchChannel(channelId);
      await loadSessionData();

      // Refresh the page to update server components
      router.refresh();
      return true;
    } catch (err) {
      logger.error('[MultiAccountProvider] Failed to switch channel:', err);
      setError(t.errors.failedToSwitch);
      return false;
    } finally {
      setLoading(false);
    }
  }, [loadSessionData, router, t]);

  // Create a new channel. Repeated calls while a request is in flight (double
  // clicks, Enter + click) share that request instead of creating duplicates.
  const createChannelInFlight = useRef<Promise<Channel | null> | null>(null);
  const [creatingChannel, setCreatingChannel] = useState(false);
  const createChannel = useCallback((data: ChannelCreateRequest, options?: { onTermsRequired?: () => void }): Promise<Channel | null> => {
    if (createChannelInFlight.current) return createChannelInFlight.current;
    const run = (async () => {
      setCreatingChannel(true);
      try {
        setError(null);

        const result = await createChannelForActiveUserResult(data);

        if (result.channel) {
          await loadSessionData();
          // The menu's live list shows the new channel right away, whichever page created it
          await refreshLiveChannels(true);
          router.refresh();
          return result.channel;
        }

        if (result.code === CREATOR_ERROR_CODES.termsRequired) {
          markCreatorTermsRequired();
          options?.onTermsRequired?.();
          return null;
        }

        setError(t.errors.failedToCreate);
        return null;
      } catch (err) {
        logger.error('[MultiAccountProvider] Failed to create channel:', err);
        setError(t.errors.failedToCreate);
        return null;
      } finally {
        createChannelInFlight.current = null;
        setCreatingChannel(false);
      }
    })();
    createChannelInFlight.current = run;
    return run;
  }, [loadSessionData, refreshLiveChannels, router, t]);

  // Reload channels now (after creating, deleting or editing a channel, or a
  // role change): the live list, which also updates the session cache when
  // it changed. Calls run one after another and each resolves once every
  // earlier reload has finished, so a navigation started after the caller's
  // await is not undone by a Server Action still in flight.
  const reloadChain = useRef<Promise<void>>(Promise.resolve());
  const reloadChannels = useCallback(() => {
    const run = reloadChain.current.then(async () => {
      try {
        setError(null);
        await refreshLiveChannels(true);
      } catch (err) {
        logger.error('[MultiAccountProvider] Failed to reload channels:', err);
        setError(t.errors.failedToLoad);
      }
    });
    reloadChain.current = run;
    return run;
  }, [refreshLiveChannels, t]);

  // Logout current account. The last account out also ends the shared
  // sign-in on the auth server (single sign-out, #291): the browser leaves for
  // the auth server's /logout chain and comes back to the home page signed out.
  const logout = useCallback(async (): Promise<boolean> => {
    try {
      setError(null);
      const authOrigin = getAuthUrl();
      const signingOut = user?.id;
      const localUserIds = localAccounts.map((a) => a.userId).filter((id) => id !== signingOut);
      // While the token still works: this browser stops getting this account's notifications
      await stopWebPushOnSignOut();
      const { signOutUrl, maintenance } = await logoutCurrentAccount(currentLocale());
      if (maintenance) {
        setError(t.errors.signOutMaintenance);
        return false;
      }
      // Sign this account out of the browser (every app)
      if (signingOut) await removeAuthAccount(authOrigin, signingOut);
      // No profile read while signed in outlives the sign-out
      invalidateProfile();
      applySessionUser(null);
      setAccounts([]);

      const next = decideAfterSignOut({ authAccounts: await fetchAuthAccounts(authOrigin), localUserIds, signOutUrl });
      if (next.kind === 'single-sign-out') {
        logger.debug('[MultiAccountProvider] Last account logged out, starting single sign-out');
        window.location.assign(next.url);
        return true;
      }
      if (next.kind === 'silent-sign-in') {
        // Another account is still signed in to the browser: use it here
        silentSignIn();
        return true;
      }
      if (next.kind === 'switch-local') {
        await switchUserAccount(next.userId, window.location.pathname);
      }
      clearClientAuthToken();
      await loadSessionData();
      router.refresh();
      return true;
    } catch (err) {
      logger.error('[MultiAccountProvider] Failed to logout:', err);
      setError(t.errors.genericError);
      return false;
    }
  }, [user?.id, localAccounts, loadSessionData, router, t, applySessionUser]);

  // Logout all accounts (and the shared sign-in)
  const logoutAll = useCallback(async (skipConfirmation = false): Promise<boolean> => {
    try {
      setError(null);

      // Confirmation should be handled by the UI component calling this function
      // skipConfirmation is true when UI has already shown confirmation dialog
      if (!skipConfirmation) {
        logger.warn('[MultiAccountProvider] logoutAll called without confirmation - UI should handle confirmation');
        return false;
      }

      await stopWebPushOnSignOut();
      const { signOutUrl, maintenance } = await logoutAllAccounts(currentLocale());
      if (maintenance) {
        setError(t.errors.signOutMaintenance);
        return false;
      }
      invalidateProfile();
      applySessionUser(null);
      setAccounts([]);
      logger.debug('[MultiAccountProvider] All accounts logged out, starting single sign-out');
      if (signOutUrl) window.location.assign(signOutUrl);
      return true;
    } catch (err) {
      logger.error('[MultiAccountProvider] Failed to logout all:', err);
      setError(t.errors.genericError);
      return false;
    }
  }, [t, applySessionUser]);

  // Refresh session data
  const refresh = useCallback(async () => {
    await loadSessionData();
  }, [loadSessionData]);

  const reloadProfile = useCallback(async () => {
    await reloadActiveProfile();
    const sessionInfo = await readSessionInfo();
    if (sessionInfo) {
      applySessionUser(sessionInfo.user);
      setAccounts(sessionInfo.accounts);
    }
  }, [applySessionUser]);

  const value: MultiAccountContextValue = {
    user,
    accounts,
    loading,
    error,
    lostAccount,
    dismissLostAccount,
    addAccount,
    switchAccount,
    removeAccount,
    switchToChannel,
    createChannel,
    creatingChannel,
    reloadChannels,
    reloadProfile,
    logout,
    logoutAll,
    refresh,
  };

  return (
    <MultiAccountContext.Provider value={value}>
      {children}
      {confirmDialog}
    </MultiAccountContext.Provider>
  );
}

/**
 * Hook to use multi-account context
 */
export function useMultiAccount() {
  const context = useContext(MultiAccountContext);

  if (!context) {
    throw new Error('useMultiAccount must be used within MultiAccountProvider');
  }

  return context;
}

/** The account context where a page may render without the provider (tests, embeds): null there */
export function useOptionalMultiAccount(): MultiAccountContextValue | null {
  return useContext(MultiAccountContext);
}

/** The active account's id, or null outside the provider (no throw: for hooks used in tests without it). */
export function useActiveUserId(): string | null {
  return useContext(MultiAccountContext)?.user?.id ?? null;
}

/**
 * Hook to get current user
 */
export function useCurrentUser() {
  const { user } = useMultiAccount();
  return user;
}

/**
 * Hook to get current channel (selected channel for active user)
 */
export function useCurrentChannel() {
  const { user } = useMultiAccount();
  return user?.channel || null;
}

/**
 * Hook to get all accounts
 */
export function useAccounts() {
  const { accounts } = useMultiAccount();
  return accounts;
}

/**
 * Hook to get all channels (channels for active user only)
 */
export function useChannels() {
  const { user } = useMultiAccount();
  return user?.channels || [];
}