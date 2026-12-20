'use client';

/**
 * The viewer's Islamic features choices (wiki E21 §5.1, owner 2026-12-20: one master switch, off
 * by default). `profile.islamic` holds the synced part for signed-in viewers; reminders and pausing
 * are per device. Until the profile route lands, everything is kept on this device.
 */
import { useSyncExternalStore } from 'react';
import type { AsrMethod, FivePrayer, HijriShift, PrayerMethod } from '@al-ummah/shared-types';

export interface IslamicPrefs {
  version: 1;
  /** Master switch: off hides every Islamic surface */
  enabled: boolean;
  cityId: string | null;
  calculationMethod: PrayerMethod;
  asrMethod: AsrMethod;
  qiblaEnabled: boolean;
  hijriEnabled: boolean;
  hijriShiftDays: HijriShift;
  ramadanMode: boolean;
  /** Device only */
  reminders: Record<FivePrayer, boolean>;
  /** Device only */
  pauseAtPrayer: boolean;
}

export const DEFAULT_ISLAMIC_PREFS: IslamicPrefs = {
  version: 1,
  enabled: false,
  cityId: null,
  calculationMethod: 'auto',
  asrMethod: 'standard',
  qiblaEnabled: true,
  hijriEnabled: true,
  hijriShiftDays: 0,
  ramadanMode: true,
  reminders: { fajr: false, dhuhr: false, asr: false, maghrib: false, isha: false },
  pauseAtPrayer: false,
};

export const ISLAMIC_PREFS_KEY = 'aun:islamic:v1';

let current: IslamicPrefs | null = null;
const listeners = new Set<() => void>();

function read(): IslamicPrefs {
  if (current) return current;
  let stored: Partial<IslamicPrefs> = {};
  try {
    const raw = window.localStorage.getItem(ISLAMIC_PREFS_KEY);
    if (raw) stored = JSON.parse(raw) as Partial<IslamicPrefs>;
  } catch {
    stored = {};
  }
  current = { ...DEFAULT_ISLAMIC_PREFS, ...stored, reminders: { ...DEFAULT_ISLAMIC_PREFS.reminders, ...stored.reminders } };
  return current;
}

export function updateIslamicPrefs(patch: Partial<IslamicPrefs>): void {
  current = { ...read(), ...patch };
  try {
    window.localStorage.setItem(ISLAMIC_PREFS_KEY, JSON.stringify(current));
  } catch {
    // Private mode: the choice lasts for this page
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (e: StorageEvent) => {
    if (e.key !== ISLAMIC_PREFS_KEY) return;
    current = null;
    listener();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

/** The server and the first paint see the defaults (all off): nothing Islamic is in the HTML */
export function useIslamicPrefs(): IslamicPrefs {
  return useSyncExternalStore(subscribe, read, () => DEFAULT_ISLAMIC_PREFS);
}
