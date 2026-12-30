'use client';

/**
 * The prayer reminder while the site is open (wiki E21 §4 21.1): 10 minutes before each prayer the
 * viewer chose, "Maghrib in 10 minutes" / "5:01 PM, Cairo", on any page. It sits where the other
 * toasts sit, below the picture on a phone and in the bottom end corner on a desktop, so it never
 * covers or pauses what is playing; in fullscreen it moves into the player. No sound, no adhan.
 * It shows once per prayer, on the page in view, and goes by itself, or with its close button.
 */
import { useEffect, useState } from 'react';
import { MoonStar, X } from 'lucide-react';
import { FIVE_PRAYERS, formatPrayerReminder, type FivePrayer } from '@al-ummah/shared-types';
import { islamicTranslations } from '@/lib/brand';
import { BodyPortal } from '@/components/ui/BodyPortal';
import { useLanguage } from '@/hooks/useLanguage';
import { cityName } from '@/lib/islamic/cities';
import { dayKey } from '@/lib/islamic/prayer-api';
import { useIslamic, useNow, usePrayerToday } from '@/lib/islamic/useIslamic';
import { keepClear } from '@/lib/notices/keep-clear';
import '@/theme/islamic.css';

const BEFORE_MS = 10 * 60_000;
/** How long it stays; the pointer or the keyboard on it keeps it */
const SHOWN_MS = 30_000;
const LAST_KEY = 'aun:islamic:last-reminder';

export function PrayerReminder() {
  const { lang, dir } = useLanguage();
  const t = islamicTranslations(lang);
  const islamic = useIslamic();
  const { city, prefs } = islamic;
  const enabled = islamic.prayer && FIVE_PRAYERS.some((p) => prefs.reminders[p]);
  const now = useNow(15_000);
  const { next } = usePrayerToday(enabled, city, prefs, now);
  const [shown, setShown] = useState<{ prayer: FivePrayer; at: number } | null>(null);
  const [held, setHeld] = useState(false);
  const [fullscreen, setFullscreen] = useState<Element | null>(null);

  useEffect(() => {
    if (!enabled || !city || !next || now === null) return;
    if (!prefs.reminders[next.name] || next.at <= now || next.at - now > BEFORE_MS) return;
    // A tab in the background leaves it to the one the viewer is looking at
    if (document.visibilityState !== 'visible') return;
    const key = `${dayKey(next.at, city.timeZone)}:${next.name}`;
    try {
      if (window.localStorage.getItem(LAST_KEY) === key) return;
      window.localStorage.setItem(LAST_KEY, key);
    } catch {
      // Private mode: without the mark it could come back on every tick, so it is not shown
      return;
    }
    setHeld(false);
    setShown({ prayer: next.name, at: next.at });
  }, [enabled, city, next, now, prefs.reminders]);

  useEffect(() => {
    if (!shown || held) return undefined;
    const id = window.setTimeout(() => setShown(null), SHOWN_MS);
    return () => window.clearTimeout(id);
  }, [shown, held]);

  // BodyPortal picks the fullscreen element when it renders: render again when that changes
  useEffect(() => {
    const onChange = () => setFullscreen(document.fullscreenElement);
    onChange();
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  if (!shown || !enabled || !city || now === null || now >= shown.at) return null;
  const text = formatPrayerReminder(lang, { prayer: shown.prayer, at: shown.at, now, timeZone: city.timeZone, city: cityName(city, lang) });
  return (
    <BodyPortal>
      <div
        ref={fullscreen ? undefined : keepClear}
        className="toast isl-reminder"
        data-fullscreen={fullscreen ? '' : undefined}
        dir={dir}
        data-testid="prayer-reminder"
        onMouseEnter={() => setHeld(true)}
        onMouseLeave={() => setHeld(false)}
        onFocus={() => setHeld(true)}
        onBlur={() => setHeld(false)}
      >
        <span className="isl-strip-icon" aria-hidden="true"><MoonStar /></span>
        <div className="isl-reminder-text" role="status">
          <p className="isl-reminder-title">{text.title}</p>
          <p className="isl-reminder-body">{text.body}</p>
        </div>
        <button type="button" className="isl-reminder-close" aria-label={t.reminder.dismiss} onClick={() => setShown(null)}>
          <X aria-hidden="true" />
        </button>
      </div>
    </BodyPortal>
  );
}
