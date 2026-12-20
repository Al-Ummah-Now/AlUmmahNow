'use client';

/**
 * The viewer's Islamic features choices (wiki E21 §5.1; owner 2026-12-20: one master switch, off by
 * default). Signed out they live on this device. Signed in they live on the account
 * (GET/PUT /api/profile/islamic) and follow the person; the device's own choices are left alone and
 * come back after signing out. Reminders and pausing at prayer time belong to the device either way.
 *
 * An account that never saved any takes this device's choices once, if the master switch is on here.
 */
import { useSyncExternalStore } from 'react';
import type { FivePrayer, IslamicAccountPrefs } from '@al-ummah/shared-types';
import { fetchClientAuthInfo } from '@/lib/auth/client-token';
import { logger } from '@/lib/logger-client';
import { getApiUrl } from '@/lib/runtime-config';

interface DeviceOnlyPrefs {
  reminders: Record<FivePrayer, boolean>;
  pauseAtPrayer: boolean;
}

export type IslamicPrefs = IslamicAccountPrefs & DeviceOnlyPrefs;

const ACCOUNT_DEFAULTS: IslamicAccountPrefs = {
  enabled: false,
  cityId: null,
  calculationMethod: 'auto',
  asrMethod: 'standard',
  qiblaEnabled: true,
  hijriEnabled: true,
  hijriShiftDays: 0,
  ramadanMode: true,
};
const DEVICE_DEFAULTS: DeviceOnlyPrefs = {
  reminders: { fajr: false, dhuhr: false, asr: false, maghrib: false, isha: false },
  pauseAtPrayer: false,
};
export const DEFAULT_ISLAMIC_PREFS: IslamicPrefs = { ...ACCOUNT_DEFAULTS, ...DEVICE_DEFAULTS };

export const DEVICE_KEY = 'aun:islamic:v1';
export const ACCOUNT_KEY = 'aun:islamic:account:v1';

interface AccountCopy {
  userId: string;
  version: number;
  prefs: IslamicAccountPrefs;
}

export interface IslamicPrefsState {
  /** False until it is known whose choices these are: nothing Islamic shows before that */
  ready: boolean;
  prefs: IslamicPrefs;
  /** The account did not take the last change; what it has is shown again */
  saveFailed: boolean;
  /** null until known */
  signedIn: boolean | null;
}

const SERVER_STATE: IslamicPrefsState = { ready: false, prefs: DEFAULT_ISLAMIC_PREFS, saveFailed: false, signedIn: null };

let device: IslamicPrefs | null = null;
/** undefined: not known yet; null: signed out */
let userId: string | null | undefined;
let account: AccountCopy | null = null;
/** The account's own answer, without changes still on their way */
let confirmed: AccountCopy | null = null;
let saveFailed = false;
let snapshot: IslamicPrefsState = SERVER_STATE;
let queue: Promise<void> = Promise.resolve();
let pending = 0;
/** Another account: answers for the one before are dropped */
let generation = 0;
const listeners = new Set<() => void>();

function readJson<T>(key: string): T | null {
  try {
    return JSON.parse(window.localStorage.getItem(key) ?? 'null') as T | null;
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Private mode: kept for this page only
  }
}

function readDevice(): IslamicPrefs {
  if (!device) {
    const stored = readJson<Partial<IslamicPrefs>>(DEVICE_KEY) ?? {};
    device = { ...DEFAULT_ISLAMIC_PREFS, ...stored, reminders: { ...DEVICE_DEFAULTS.reminders, ...stored.reminders } };
  }
  return device;
}

const accountPart = (p: IslamicAccountPrefs): IslamicAccountPrefs => ({
  enabled: p.enabled,
  cityId: p.cityId,
  calculationMethod: p.calculationMethod,
  asrMethod: p.asrMethod,
  qiblaEnabled: p.qiblaEnabled,
  hijriEnabled: p.hijriEnabled,
  hijriShiftDays: p.hijriShiftDays,
  ramadanMode: p.ramadanMode,
});

function publish(): void {
  const own = readDevice();
  const { reminders, pauseAtPrayer } = own;
  if (userId === undefined) snapshot = SERVER_STATE;
  else if (userId === null) snapshot = { ready: true, prefs: own, saveFailed: false, signedIn: false };
  else snapshot = { ready: account !== null, prefs: { ...(account?.prefs ?? ACCOUNT_DEFAULTS), reminders, pauseAtPrayer }, saveFailed, signedIn: true };
  for (const listener of listeners) listener();
}

type Answer = IslamicAccountPrefs & { version: number };

async function request(body?: Partial<IslamicAccountPrefs> & { version: number }): Promise<{ status: number; answer: Answer | null }> {
  const { accessToken } = await fetchClientAuthInfo();
  if (!accessToken) return { status: 401, answer: null };
  const res = await fetch(`${getApiUrl()}/api/profile/islamic`, {
    method: body ? 'PUT' : 'GET',
    headers: { Authorization: `Bearer ${accessToken}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    cache: 'no-store',
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (res.ok) return { status: res.status, answer: (await res.json()) as Answer };
  if (res.status === 409) return { status: 409, answer: ((await res.json()) as { current?: Answer }).current ?? null };
  return { status: res.status, answer: null };
}

function confirm(answer: Answer, id: string): AccountCopy {
  confirmed = { userId: id, version: answer.version, prefs: accountPart(answer) };
  writeJson(ACCOUNT_KEY, confirmed);
  return confirmed;
}

/** Sends one change; another device's newer choices are kept, with this change on top */
async function save(patch: Partial<IslamicAccountPrefs>, id: string, mine: number): Promise<void> {
  let ok = false;
  try {
    for (let attempt = 0; attempt < 2 && !ok; attempt++) {
      if (!confirmed) {
        const { answer } = await request();
        if (mine !== generation) return;
        if (!answer) break;
        confirm(answer, id);
      }
      const { status, answer } = await request({ version: confirmed!.version, ...patch });
      if (mine !== generation) return;
      if (answer) confirm(answer, id);
      ok = status === 200;
      if (!ok && status !== 409) break;
    }
  } catch (error) {
    logger.warn('[islamic] Preferences not saved', { error });
  }
  if (mine !== generation) return;
  pending -= 1;
  saveFailed = !ok;
  // Later changes are still on their way: their answer settles what is shown
  if (pending === 0 && confirmed) account = confirmed;
  publish();
}

function enqueue(patch: Partial<IslamicAccountPrefs>, id: string): void {
  const mine = generation;
  pending += 1;
  queue = queue.then(() => (mine === generation ? save(patch, id, mine) : undefined));
}

export function updateIslamicPrefs(patch: Partial<IslamicPrefs>): void {
  const { reminders, pauseAtPrayer, ...shared } = patch;
  const local: Partial<IslamicPrefs> = { ...(reminders ? { reminders } : {}), ...(pauseAtPrayer !== undefined ? { pauseAtPrayer } : {}) };
  if (userId) {
    if (Object.keys(shared).length > 0) {
      account = { userId, version: account?.version ?? 0, prefs: { ...(account?.prefs ?? ACCOUNT_DEFAULTS), ...shared } };
      saveFailed = false;
      enqueue(shared, userId);
    }
  } else Object.assign(local, shared);
  if (Object.keys(local).length > 0) {
    device = { ...readDevice(), ...local };
    writeJson(DEVICE_KEY, device);
  }
  publish();
}

let identifying: Promise<void> | null = null;
let loadedFor: string | null = null;

/**
 * Finds out whose choices to show, and reads the account's. Called while any Islamic feature is on,
 * and again when the account changes; cheap when nothing did.
 */
export function syncIslamicPrefs(): Promise<void> {
  identifying ??= (async () => {
    const info = await fetchClientAuthInfo();
    const next = info.accessToken ? (info.userId ?? null) : null;
    if (next !== userId) {
      generation += 1;
      pending = 0;
      saveFailed = false;
      confirmed = null;
      loadedFor = null;
      userId = next;
      const copy = readJson<AccountCopy>(ACCOUNT_KEY);
      account = next && copy?.userId === next && copy.prefs ? { ...copy, prefs: { ...ACCOUNT_DEFAULTS, ...copy.prefs } } : null;
      // Signed out or someone else: the last account's copy does not stay on the device
      if (!account) writeJson(ACCOUNT_KEY, null);
      publish();
    }
    if (!next || loadedFor === next) return;
    const mine = generation;
    const { status, answer } = await request();
    if (mine !== generation) return;
    if (!answer) {
      logger.warn('[islamic] Preferences not read', { status });
      return;
    }
    loadedFor = next;
    confirm(answer, next);
    if (pending === 0) account = confirmed;
    const own = readDevice();
    if (answer.version === 0 && own.enabled && pending === 0) {
      account = { userId: next, version: 0, prefs: accountPart(own) };
      enqueue(accountPart(own), next);
    }
    publish();
  })()
    .catch((error: unknown) => logger.warn('[islamic] Preferences not read', { error }))
    .finally(() => {
      identifying = null;
    });
  return identifying;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (e: StorageEvent) => {
    if (e.key === DEVICE_KEY) device = null;
    else if (e.key === ACCOUNT_KEY && userId && pending === 0) {
      const copy = readJson<AccountCopy>(ACCOUNT_KEY);
      if (copy?.userId !== userId) return;
      confirmed = copy;
      account = copy;
    } else return;
    publish();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

/** The server and the first paint see nothing on: nothing Islamic is in the HTML */
export function useIslamicPrefs(): IslamicPrefsState {
  return useSyncExternalStore(subscribe, () => snapshot, () => SERVER_STATE);
}

/** Tests: a new page. */
export function resetIslamicPrefs(): void {
  generation += 1;
  device = null;
  userId = undefined;
  account = null;
  confirmed = null;
  saveFailed = false;
  snapshot = SERVER_STATE;
  queue = Promise.resolve();
  pending = 0;
  identifying = null;
  loadedFor = null;
}
