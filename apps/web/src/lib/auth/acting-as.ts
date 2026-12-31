/**
 * Who this browser last showed as acting (account and channel), shared by its tabs. The session
 * cookie decides; this note only lets the pages agree with it:
 * - the other open tabs hear of a switch and load the session again, so none keeps showing an
 *   identity the site no longer sends;
 * - a page notices when the account it showed is gone without anyone signing it out here.
 * It also remembers the auth server's active account as last seen, so a switch made in another app
 * is followed once, and an old answer never undoes a switch made here.
 */
export const ACTING_AS_KEY = 'aun_acting_as';
export const AUTH_ACTIVE_KEY = 'aun_auth_active';

export interface ActingAs {
  userId: string;
  channelId: string | null;
  name: string;
}

function storage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function parse(raw: string | null): ActingAs | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<ActingAs> | null;
    if (!value || typeof value.userId !== 'string') return null;
    return {
      userId: value.userId,
      channelId: typeof value.channelId === 'string' ? value.channelId : null,
      name: typeof value.name === 'string' ? value.name : '',
    };
  } catch {
    return null;
  }
}

export function readActingAs(): ActingAs | null {
  try {
    return parse(storage()?.getItem(ACTING_AS_KEY) ?? null);
  } catch {
    return null;
  }
}

/** Written only when it changed: every write tells the other tabs. */
export function rememberActingAs(next: ActingAs | null): void {
  try {
    const ls = storage();
    if (!ls) return;
    if (!next) ls.removeItem(ACTING_AS_KEY);
    else if (ls.getItem(ACTING_AS_KEY) !== JSON.stringify(next)) ls.setItem(ACTING_AS_KEY, JSON.stringify(next));
  } catch {
    // Storage blocked or full: the tabs then agree at their next load
  }
}

/** Calls back when another tab shows another identity (null: signed out). Returns the unsubscribe. */
export function onActingAsChanged(listener: (now: ActingAs | null) => void): () => void {
  const onStorage = (event: StorageEvent) => {
    // key null: the whole storage was cleared
    if (event.key === ACTING_AS_KEY || event.key === null) listener(event.key === null ? null : parse(event.newValue));
  };
  window.addEventListener('storage', onStorage);
  return () => window.removeEventListener('storage', onStorage);
}

/** The auth server's active account as last seen here; undefined when storage cannot be used. */
export function lastAuthActive(): string | null | undefined {
  try {
    const ls = storage();
    return ls ? ls.getItem(AUTH_ACTIVE_KEY) : undefined;
  } catch {
    return undefined;
  }
}

export function rememberAuthActive(userId: string): void {
  try {
    storage()?.setItem(AUTH_ACTIVE_KEY, userId);
  } catch {
    // As above
  }
}
