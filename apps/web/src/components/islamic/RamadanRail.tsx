'use client';

/**
 * Home's Ramadan rail (wiki E21 §4 21.2): admin-curated videos for the active season, with the day's
 * iftar (Maghrib) and suhoor (Fajr) times under the heading, and "Iftar in 25 min" in the last hour. Only with Ramadan mode on and only
 * during the season (provider Hijri month 9 or an admin override); an empty rail is not shown.
 */
import { useEffect, useState } from 'react';
import { MoonStar } from 'lucide-react';
import { fillTemplate, islamicTranslations, type VideoObject } from '@al-ummah/shared-types';
import { HomeRailRow } from '@/components/home/HomeRails';
import { useLanguage } from '@/hooks/useLanguage';
import { useViewerBlocks } from '@/components/viewer-blocks/ViewerBlocksProvider';
import { getApiUrl } from '@/lib/runtime-config';
import { dayKey } from '@/lib/islamic/prayer-api';
import { useIslamic, useNow, usePrayerToday } from '@/lib/islamic/useIslamic';
import { iftarText, prayerTime } from './format';

/** The live line shows in the last hour before Maghrib */
const IFTAR_SOON_MS = 60 * 60_000;

interface Season {
  kind: 'ramadan' | 'dhul-hijjah' | 'jumuah';
  title: { en: string; ar: string };
  videos: VideoObject[];
}

export function RamadanRail() {
  const { lang } = useLanguage();
  const t = islamicTranslations(lang);
  const islamic = useIslamic();
  const now = useNow();
  const { today } = usePrayerToday(islamic.ramadan, islamic.city, islamic.prefs, now);
  const { filter } = useViewerBlocks();
  const [season, setSeason] = useState<Season | null>(null);
  const date = now !== null ? dayKey(now, islamic.city?.timeZone ?? 'UTC') : null;

  useEffect(() => {
    if (!islamic.ramadan || !date) return;
    let live = true;
    fetch(`${getApiUrl()}/api/islamic/season?date=${date}`, { credentials: 'omit' })
      .then((r) => (r.ok ? r.json() : null))
      .then((body: { result?: { season: Season | null } } | null) => {
        if (live) setSeason(body?.result?.season ?? null);
      })
      .catch(() => {
        if (live) setSeason(null);
      });
    return () => {
      live = false;
    };
  }, [islamic.ramadan, date]);

  if (!islamic.ramadan || !season || season.kind !== 'ramadan') return null;
  const videos = filter(season.videos, (v) => ({ channelId: v.channelId }));
  if (videos.length === 0) return null;

  // Iftar is today's Maghrib; suhoor ends at the next Fajr
  const markers = today && islamic.city ? fillTemplate(lang, t.ramadan.markers, {
    iftar: fillTemplate(lang, t.ramadan.iftar, { time: prayerTime(lang, today.maghrib, islamic.city.timeZone) }),
    suhoor: fillTemplate(lang, t.ramadan.suhoor, { time: prayerTime(lang, today.fajr, islamic.city.timeZone) }),
  }) : null;

  const untilIftar = today && now !== null ? Date.parse(today.maghrib) - now : 0;
  const soon = markers !== null && untilIftar > 0 && untilIftar <= IFTAR_SOON_MS;

  return (
    <div className="hr-stack">
      <HomeRailRow
      rail={{ key: 'featured', rail: 'season:ramadan', info: { mode: 'season', label: 'ramadan', signalItems: 0, computedAt: '' }, data: videos }}
      heading={lang === 'ar' ? season.title.ar : season.title.en}
      index={0}
      icon={MoonStar}
      href={null}
      subtitle={soon ? <><strong className="isl-iftar-live" data-testid="iftar-live">{iftarText(lang, untilIftar)}</strong>{markers}</> : markers}
        testId="ramadan-rail"
      />
    </div>
  );
}
