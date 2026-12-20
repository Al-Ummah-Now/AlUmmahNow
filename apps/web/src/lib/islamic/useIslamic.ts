'use client';

/**
 * What the viewer sees of the Islamic features: the admin switches (`/api/me/features`, group
 * `islamic`) AND the viewer's own master switch (owner 2026-12-20). Every surface asks here, so a
 * feature that is off, unconfigured or switched off by the viewer renders nothing at all.
 */
import { useEffect, useState } from 'react';
import { FIVE_PRAYERS, type FivePrayer, type PrayerName } from '@al-ummah/shared-types';
import { useFeatures } from '@/hooks/useFeatures';
import { cityById, resolveMethod, type PrayerCity } from './cities';
import { useIslamicPrefs, type IslamicPrefs } from './prefs';
import { dayKey, fetchHijriMonth, fetchPrayerMonth, shiftDay, type PrayerDay, type PrayerMonth } from './prayer-api';

export interface IslamicState {
  /** Any admin switch of the group is on: Settings shows the section */
  available: boolean;
  features: { prayerTimes: boolean; qibla: boolean; hijriCalendar: boolean; ramadanMode: boolean };
  prefs: IslamicPrefs;
  city: PrayerCity | null;
  /** Each surface, after both switches */
  prayer: boolean;
  qibla: boolean;
  hijri: boolean;
  ramadan: boolean;
}

export function useIslamic(): IslamicState {
  const { features, ready } = useFeatures();
  const prefs = useIslamicPrefs();
  const city = cityById(prefs.cityId);
  const f = {
    prayerTimes: !!features.prayerTimes,
    qibla: !!features.qibla,
    hijriCalendar: !!features.hijriCalendar,
    ramadanMode: !!features.ramadanMode,
  };
  const on = ready && prefs.enabled;
  return {
    available: ready && (f.prayerTimes || f.qibla || f.hijriCalendar || f.ramadanMode),
    features: f,
    prefs,
    city,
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

export interface NextPrayer {
  name: FivePrayer;
  at: number;
}

export interface PrayerToday {
  status: 'loading' | 'ready' | 'error';
  month: PrayerMonth | null;
  today: PrayerDay | null;
  /** The next of the five prayers (tomorrow's Fajr after Isha) */
  next: NextPrayer | null;
  /** The prayer whose time began last, today */
  current: FivePrayer | null;
}

const monthOf = (key: string) => key.slice(0, 7);

/** Today's times in the chosen city, and the next prayer, from the cached month(s) */
export function usePrayerToday(enabled: boolean, city: PrayerCity | null, prefs: IslamicPrefs, now: number | null): PrayerToday {
  const [state, setState] = useState<PrayerToday>({ status: 'loading', month: null, today: null, next: null, current: null });
  const todayKey = city && now !== null ? dayKey(now, city.timeZone) : null;
  const method = resolveMethod(prefs.calculationMethod, city);

  useEffect(() => {
    if (!enabled || !city || !todayKey || now === null) return;
    let live = true;
    const tomorrowKey = shiftDay(todayKey, 1);
    const months = Array.from(new Set([monthOf(todayKey), monthOf(tomorrowKey)]));
    Promise.all(months.map((m) => fetchPrayerMonth(city.id, m, method, prefs.asrMethod)))
      .then((loaded) => {
        if (!live) return;
        const days = loaded.flatMap((m) => m.days);
        const today = days.find((d) => d.date === todayKey) ?? null;
        const tomorrow = days.find((d) => d.date === tomorrowKey) ?? null;
        if (!today) throw new Error('day_missing');
        let next: NextPrayer | null = null;
        let current: FivePrayer | null = null;
        for (const name of FIVE_PRAYERS) {
          const at = Date.parse(today[name]);
          if (at > now) {
            next = { name, at };
            break;
          }
          current = name;
        }
        if (!next && tomorrow) next = { name: 'fajr', at: Date.parse(tomorrow.fajr) };
        setState({ status: 'ready', month: loaded[0], today, next, current });
      })
      .catch(() => {
        if (live) setState({ status: 'error', month: null, today: null, next: null, current: null });
      });
    return () => {
      live = false;
    };
    // `now` moves every tick; the month only changes with the day, the city or the method
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, city?.id, todayKey, method, prefs.asrMethod, now === null ? null : Math.floor(now / 60_000)]);

  return state;
}

/** The Hijri date of a calendar day (YYYY-MM-DD), with the viewer's shift; null until read */
export function useHijriFor(enabled: boolean, dateKey: string | null, shift: number) {
  const [hijri, setHijri] = useState<PrayerDay['hijri'] | null>(null);
  useEffect(() => {
    if (!enabled || !dateKey) return;
    let live = true;
    // The shift moves which day's Hijri date is shown; it may sit in the neighbouring month
    const target = shiftDay(dateKey, shift);
    fetchHijriMonth(monthOf(target))
      .then((m) => {
        if (live) setHijri(m.days.find((d) => d.date === target)?.hijri ?? null);
      })
      .catch(() => {
        if (live) setHijri(null);
      });
    return () => {
      live = false;
    };
  }, [enabled, dateKey, shift]);
  return hijri;
}

export const SHOWN_TIMES: readonly PrayerName[] = ['fajr', 'sunrise', 'dhuhr', 'asr', 'maghrib', 'isha'];
