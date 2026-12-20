'use client';

/**
 * What the viewer sees of the Islamic features: the admin switches (`/api/me/features`, group
 * `islamic`) AND the viewer's own master switch (owner 2026-12-20). Every surface asks here, so a
 * feature that is off, unconfigured or switched off by the viewer renders nothing at all.
 */
import { useEffect, useMemo, useState } from 'react';
import { FIVE_PRAYERS, type FivePrayer, type PrayerName } from '@al-ummah/shared-types';
import { useFeatures } from '@/hooks/useFeatures';
import { logger } from '@/lib/logger-client';
import { lookupCity, storedCity, type CityRecord, type PrayerCity } from './cities';
import { syncIslamicPrefs, useIslamicPrefs, type IslamicPrefs } from './prefs';
import { dayKey, fetchHijriMonth, fetchPrayerMonth, shiftDay, type PrayerDay, type PrayerMonth } from './prayer-api';

export interface IslamicState {
  /** Any admin switch of the group is on: Settings shows the section */
  available: boolean;
  /** Whose choices these are is known (the account's are read) */
  ready: boolean;
  features: { prayerTimes: boolean; qibla: boolean; hijriCalendar: boolean; ramadanMode: boolean };
  prefs: IslamicPrefs;
  saveFailed: boolean;
  /** null until known */
  signedIn: boolean | null;
  city: PrayerCity | null;
  /** The method `auto` uses in the chosen city */
  defaultMethod: number | null;
  /** Each surface, after both switches */
  prayer: boolean;
  qibla: boolean;
  hijri: boolean;
  ramadan: boolean;
}

/** The chosen city's name, place and time zone: from this device when it has them, checked once a page */
function useCity(cityId: string | null): CityRecord | null {
  const [record, setRecord] = useState<CityRecord | null>(null);
  useEffect(() => {
    if (!cityId) return setRecord(null);
    let live = true;
    const stored = storedCity(cityId);
    if (stored) setRecord(stored);
    lookupCity(cityId)
      .then((found) => {
        if (live) setRecord(found);
      })
      .catch((error: unknown) => logger.warn('[islamic] City not read', { error }));
    return () => {
      live = false;
    };
  }, [cityId]);
  return record && record.city.id === cityId ? record : null;
}

export function useIslamic(): IslamicState {
  const { features, ready: featuresReady } = useFeatures();
  const { prefs, ready: prefsReady, saveFailed, signedIn } = useIslamicPrefs();
  const f = {
    prayerTimes: !!features.prayerTimes,
    qibla: !!features.qibla,
    hijriCalendar: !!features.hijriCalendar,
    ramadanMode: !!features.ramadanMode,
  };
  const available = featuresReady && (f.prayerTimes || f.qibla || f.hijriCalendar || f.ramadanMode);
  // A new answer about features also comes with another account: whose choices these are is checked again
  useEffect(() => {
    if (available) void syncIslamicPrefs();
  }, [available, features]);
  const on = available && prefsReady && prefs.enabled;
  const record = useCity(on ? prefs.cityId : null);
  const city = record?.city ?? null;
  return {
    available,
    ready: prefsReady,
    features: f,
    prefs,
    saveFailed,
    signedIn,
    city,
    defaultMethod: record?.defaultMethod ?? null,
    prayer: on && f.prayerTimes && !!city,
    qibla: on && f.qibla && prefs.qiblaEnabled && !!city,
    hijri: on && f.hijriCalendar && prefs.hijriEnabled,
    ramadan: on && f.ramadanMode && f.prayerTimes && f.hijriCalendar && prefs.ramadanMode,
  };
}

/** The clock, ticking every `everyMs`; null until mounted (the server never renders a time) */
export function useNow(everyMs = 30_000): number | null {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), everyMs);
    return () => window.clearInterval(id);
  }, [everyMs]);
  return now;
}

export interface PrayerAt {
  name: FivePrayer;
  at: number;
}

export interface PrayerToday {
  status: 'loading' | 'ready' | 'error';
  month: PrayerMonth | null;
  today: PrayerDay | null;
  /** The five prayers of yesterday, today and tomorrow, in order (Isha can fall after midnight) */
  prayers: PrayerAt[];
  next: PrayerAt | null;
}

const monthOf = (key: string) => key.slice(0, 7);

const NONE: PrayerToday = { status: 'loading', month: null, today: null, prayers: [], next: null };

/** Today's times in the chosen city, and the next prayer, from the cached month(s) */
export function usePrayerToday(enabled: boolean, city: PrayerCity | null, prefs: IslamicPrefs, now: number | null): PrayerToday {
  const todayKey = enabled && city && now !== null ? dayKey(now, city.timeZone) : null;
  const wanted = todayKey && city ? `${city.id}|${todayKey}|${prefs.calculationMethod}|${prefs.asrMethod}` : null;
  const [loaded, setLoaded] = useState<{ wanted: string; months: PrayerMonth[] | null } | null>(null);

  useEffect(() => {
    if (!wanted || !city || !todayKey) return undefined;
    let live = true;
    const months = Array.from(new Set([monthOf(todayKey), monthOf(shiftDay(todayKey, -1)), monthOf(shiftDay(todayKey, 1))]));
    Promise.all(months.map((m) => fetchPrayerMonth(city.id, m, prefs.calculationMethod, prefs.asrMethod)))
      .then((answer) => {
        if (live) setLoaded({ wanted, months: answer });
      })
      .catch((error: unknown) => {
        logger.warn('[islamic] Prayer times not read', { error });
        if (live) setLoaded({ wanted, months: null });
      });
    return () => {
      live = false;
    };
    // `wanted` names the city, the day, the method and Asr
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wanted]);

  const days = useMemo(() => {
    if (!todayKey || !loaded?.months || loaded.wanted !== wanted) return null;
    const all = loaded.months.flatMap((m) => m.days);
    const near = [shiftDay(todayKey, -1), todayKey, shiftDay(todayKey, 1)].map((key) => all.find((d) => d.date === key));
    const prayers = near.flatMap((day) => (day ? FIVE_PRAYERS.map((name) => ({ name, at: Date.parse(day.times[name]) })) : []));
    return { today: near[1] ?? null, prayers };
  }, [loaded, wanted, todayKey]);

  if (!wanted || now === null || loaded?.wanted !== wanted) return NONE;
  if (!loaded.months || !days?.today) return { ...NONE, status: 'error' };
  return { status: 'ready', month: loaded.months[0], today: days.today, prayers: days.prayers, next: days.prayers.find((p) => p.at > now) ?? null };
}

/** The Hijri date of a calendar day (YYYY-MM-DD), with the viewer's shift; null until read */
export function useHijriFor(enabled: boolean, dateKey: string | null, shift: number) {
  const [hijri, setHijri] = useState<PrayerDay['hijri'] | null>(null);
  useEffect(() => {
    if (!enabled || !dateKey) return setHijri(null);
    let live = true;
    // The shift moves which day's Hijri date is shown; it may sit in the neighbouring month
    const target = shiftDay(dateKey, shift);
    fetchHijriMonth(monthOf(target))
      .then((m) => {
        if (live) setHijri(m.days.find((d) => d.date === target)?.hijri ?? null);
      })
      .catch(() => {
        // The date line simply has no Hijri part
        if (live) setHijri(null);
      });
    return () => {
      live = false;
    };
  }, [enabled, dateKey, shift]);
  return hijri;
}

export const SHOWN_TIMES: readonly PrayerName[] = ['fajr', 'sunrise', 'dhuhr', 'asr', 'maghrib', 'isha'];
