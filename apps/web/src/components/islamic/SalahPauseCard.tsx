/**
 * The player's "Time for salah" card (wiki E21 §4 21.1; UNIFY §4). With "Pause videos at prayer
 * time" on, on this device, playback pauses once when a prayer's time begins and this card covers
 * the player. Resume later (primary): the video stays paused, its place is kept (the player saves
 * progress on pause), the card closes and the player shows Resume. Keep watching (secondary): the card
 * closes and playback continues at once. It never plays adhan audio and never resumes by itself.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Clock, MoonStar, Play } from 'lucide-react';
import type { Player } from 'video.js';
import { fillTemplate, FIVE_PRAYERS, islamicTranslations, type FivePrayer } from '@al-ummah/shared-types';
import { cityName } from '@/lib/islamic/cities';
import { dayKey } from '@/lib/islamic/prayer-api';
import { useIslamic, useNow, usePrayerToday } from '@/lib/islamic/useIslamic';
import { prayerTime } from './format';
import '@/theme/islamic.css';

/** How long after a prayer's time begins playback may still be paused for it */
const PAUSE_WINDOW_MS = 10 * 60_000;
const LAST_KEY = 'aun:islamic:last-pause';

export interface SalahPause {
  prayer: FivePrayer;
  at: number;
}

export interface SalahPauseState {
  /** The card, while it is open */
  pause: SalahPause | null;
  /** The player's Resume button, after Resume later and until playback starts */
  resumeShown: boolean;
  resumeLater: () => void;
  keepWatching: () => void;
  resume: () => void;
}

/** Pauses `player` once per prayer while the viewer's pause switch is on; the card's state */
export function useSalahPause(player: Player | null): SalahPauseState {
  const islamic = useIslamic();
  const enabled = islamic.prayer && islamic.prefs.pauseAtPrayer;
  const now = useNow(15_000);
  const { today } = usePrayerToday(enabled, islamic.city, islamic.prefs, now);
  const [shown, setShown] = useState<SalahPause | null>(null);
  const todayRef = useRef(today);
  todayRef.current = today;

  const check = useCallback(() => {
    const day = todayRef.current;
    if (!enabled || !player || !day || !islamic.city || player.paused()) return;
    const t = Date.now();
    for (const name of FIVE_PRAYERS) {
      const at = Date.parse(day[name]);
      if (t < at || t >= at + PAUSE_WINDOW_MS) continue;
      const key = `${dayKey(at, islamic.city.timeZone)}:${name}`;
      try {
        if (window.localStorage.getItem(LAST_KEY) === key) return;
        window.localStorage.setItem(LAST_KEY, key);
      } catch {
        // Private mode: pauses once for this page
      }
      player.pause();
      setShown({ prayer: name, at });
      return;
    }
  }, [enabled, player, islamic.city]);

  useEffect(() => {
    check();
  }, [check, now, today]);

  useEffect(() => {
    if (!player || !enabled) return undefined;
    player.on('playing', check);
    return () => player.off('playing', check);
  }, [player, enabled, check]);

  // After Resume later the player shows Resume until playback starts again, by any control
  const [resumeShown, setResumeShown] = useState(false);
  useEffect(() => {
    if (!player || !resumeShown) return undefined;
    const hide = () => setResumeShown(false);
    player.on('play', hide);
    return () => player.off('play', hide);
  }, [player, resumeShown]);

  const resumeLater = useCallback(() => {
    setShown(null);
    setResumeShown(true);
  }, []);
  const keepWatching = useCallback(() => {
    setShown(null);
    void player?.play();
  }, [player]);
  const resume = useCallback(() => {
    setResumeShown(false);
    void player?.play();
  }, [player]);

  return { pause: shown, resumeShown, resumeLater, keepWatching, resume };
}

export function SalahPauseCard({ pause, lang, dir, onResumeLater, onKeepWatching }: { pause: SalahPause; lang: string; dir: 'ltr' | 'rtl'; onResumeLater: () => void; onKeepWatching: () => void }) {
  const t = islamicTranslations(lang);
  const { city } = useIslamic();
  const prayer = t.prayers[pause.prayer];
  return (
    <div className="vjs-fanous-end isl-salah" dir={dir} role="dialog" aria-modal="false" aria-labelledby="isl-salah-title" data-testid="salah-card">
      <div className="isl-salah-card">
        <span className="isl-salah-icon" aria-hidden="true">
          <MoonStar />
        </span>
        <p id="isl-salah-title" className="isl-salah-title">{fillTemplate(lang, t.salah.title, { prayer })}</p>
        <p className="isl-salah-meta">
          <Clock aria-hidden="true" />
          {city ? `${prayerTime(lang, pause.at, city.timeZone)}${lang === 'ar' ? '، ' : ' · '}${cityName(city, lang)}` : null}
        </p>
        <div className="isl-salah-actions">
          <button type="button" className="vjs-fanous-btn vjs-fanous-btn-primary" onClick={onResumeLater} data-testid="salah-resume-later">
            <span className="vjs-fanous-btn-label">{t.salah.resumeLater}</span>
          </button>
          <button type="button" className="vjs-fanous-btn vjs-fanous-btn-secondary" onClick={onKeepWatching} data-testid="salah-keep-watching">
            <span className="vjs-fanous-btn-label">{t.salah.keepWatching}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

/** The player's Resume button after Resume later: plays from the kept place */
export function SalahResumeButton({ lang, onResume }: { lang: string; onResume: () => void }) {
  const t = islamicTranslations(lang);
  return (
    <div className="isl-salah-resume">
      <button type="button" className="vjs-fanous-btn vjs-fanous-btn-primary" onClick={onResume} data-testid="salah-resume">
        <Play aria-hidden="true" />
        <span className="vjs-fanous-btn-label">{t.salah.resume}</span>
      </button>
    </div>
  );
}
