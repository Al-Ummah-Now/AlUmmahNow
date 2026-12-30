'use client';

/**
 * Home's Ramadan section (wiki E21 §4 21.2): the day's iftar (Maghrib) and the end of suhoor (the
 * next Fajr), "Iftar in 25 min" in the last hour, and the season's videos when an admin has published one. Only with Ramadan mode on, and
 * only in Ramadan: month 9 of the viewer's Hijri date (with their own day or two), or the dates of a
 * published Ramadan season.
 */
import { useEffect, useState } from 'react';
import { MoonStar } from 'lucide-react';
import { fillTemplate, type FivePrayer, type VideoObject } from '@al-ummah/shared-types';
import { islamicTranslations } from '@/lib/brand';
import { HomeRailRow } from '@/components/home/HomeRails';
import { useFeatures } from '@/hooks/useFeatures';
import { useLanguage } from '@/hooks/useLanguage';
import { useSuggestions } from '@/components/not-interested/NotInterestedProvider';
import { useViewerBlocks } from '@/components/viewer-blocks/ViewerBlocksProvider';
import { logger } from '@/lib/logger-client';
import { getApiUrl } from '@/lib/runtime-config';
import { dayKey } from '@/lib/islamic/prayer-api';
import { useHijriFor, useIslamic, useNow, usePrayerToday } from '@/lib/islamic/useIslamic';
import { detectBrowserTimeZone } from '@/lib/notifications/prayer-quiet-windows';
import { iftarText, prayerTime } from './format';
import { KeptSpace } from './KeptSpace';

const RAMADAN = 9;
/** The live line shows in the last hour before Maghrib */
const IFTAR_SOON_MS = 60 * 60_000;

interface Season {
  kind: 'ramadan' | 'dhul_hijjah' | 'other';
  title: { en: string; ar: string };
  videos: VideoObject[];
}

export function RamadanRail() {
  const { lang } = useLanguage();
  const t = islamicTranslations(lang);
  const islamic = useIslamic();
  const { city, ramadan } = islamic;
  const now = useNow();
  const date = now !== null ? dayKey(now, city?.timeZone ?? detectBrowserTimeZone() ?? 'UTC') : null;
  const hijri = useHijriFor(ramadan, date, islamic.prefs.hijriShiftDays);
  /** undefined: not read yet */
  const [season, setSeason] = useState<Season | null | undefined>();
  const { ready: featuresKnown } = useFeatures();
  const { filter } = useViewerBlocks();
  const { filter: filterSuggestions } = useSuggestions();

  useEffect(() => {
    if (!ramadan || !date) return undefined;
    let live = true;
    fetch(`${getApiUrl()}/api/v1/islamic/season?date=${date}`, { credentials: 'omit' })
      .then(async (res) => (res.ok ? ((await res.json()) as { data: { season: Season | null } }).data.season : null))
      .catch((error: unknown) => {
        logger.warn('[islamic] Season not read', { error });
        return null;
      })
      .then((found) => {
        if (live) setSeason(found?.kind === 'ramadan' ? found : null);
      });
    return () => {
      live = false;
    };
  }, [ramadan, date]);

  const shown = ramadan && (hijri?.month === RAMADAN || !!season);
  const { prayers } = usePrayerToday(shown, city, islamic.prefs, now);

  // What comes next: after tonight's iftar, tomorrow's
  const upcoming = (name: FivePrayer) => prayers.find((p) => p.name === name && now !== null && p.at > now);
  const fajr = upcoming('fajr');
  const maghrib = upcoming('maghrib');
  const markers = city && fajr && maghrib
    ? fillTemplate(lang, t.ramadan.markers, {
        iftar: fillTemplate(lang, t.ramadan.iftar, { time: prayerTime(lang, maghrib.at, city.timeZone) }),
        suhoor: fillTemplate(lang, t.ramadan.suhoor, { time: prayerTime(lang, fajr.at, city.timeZone) }),
      })
    : null;
  const untilIftar = maghrib && now !== null ? maghrib.at - now : null;
  const soon = markers !== null && untilIftar !== null && untilIftar <= IFTAR_SOON_MS;
  const videos = filterSuggestions(filter(season?.videos ?? [], (v) => ({ channelId: v.channelId })));
  const shows = shown && (!!markers || videos.length > 0);
  // Switched off, or another month and no season
  const none = featuresKnown && islamic.ready && (!ramadan || (hijri !== null && hijri.month !== RAMADAN && season === null));

  return (
    <KeptSpace place="ramadan" shows={shows} none={none}>
      {shows && (
        <div className="hr-stack" data-testid="ramadan-row">
          <HomeRailRow
            rail={{ key: 'featured', rail: 'season:ramadan', info: { mode: 'featured', label: 'featured', signalItems: 0, computedAt: '' }, data: videos }}
            heading={(lang === 'ar' ? season?.title.ar : season?.title.en) ?? t.ramadan.title}
            index={0}
            icon={MoonStar}
            href={null}
            subtitle={soon ? <><strong className="isl-iftar-live" data-testid="iftar-live">{iftarText(lang, untilIftar)}</strong>{markers}</> : markers}
            testId="ramadan-rail"
          />
        </div>
      )}
    </KeptSpace>
  );
}
