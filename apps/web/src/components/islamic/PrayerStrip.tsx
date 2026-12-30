'use client';

/**
 * Home's prayer strip (wiki E21 §4 21.1; UNIFY §7): one line, prayer first, then how long until it
 * and the city: "Asr 2:47 PM · in 47 min · Cairo" / «العصر ٢:٤٧ م، بعد ٤٧ دقيقة، القاهرة». Only
 * with the viewer's switch on and a city chosen; it opens the prayer times page. Nothing shows while
 * the month is loading or unavailable, but its place is kept from the first paint (lib/home/kept-space.ts).
 */
import { ChevronRight, MoonStar } from 'lucide-react';
import { fillTemplate } from '@al-ummah/shared-types';
import { islamicTranslations } from '@/lib/brand';
import Link from '@/components/common/AppLink';
import { useFeatures } from '@/hooks/useFeatures';
import { useLanguage } from '@/hooks/useLanguage';
import { cityName } from '@/lib/islamic/cities';
import { useIslamic, useNow, usePrayerToday } from '@/lib/islamic/useIslamic';
import { prayerTime, untilText } from './format';
import { KeptSpace } from './KeptSpace';
import '@/theme/islamic.css';

/** English «·» between parts; the line wraps only here */
function Dot() {
  return <span className="isl-strip-dot" aria-hidden="true">·</span>;
}

/** Arabic uses «،» (UNIFY §7, §10), kept on its word so it never starts a wrapped line */
function sep(lang: string) {
  return lang === 'ar' ? '،' : '';
}

export function PrayerStrip() {
  const { ready: featuresKnown } = useFeatures();
  const { ready, features, prefs, prayer, city } = useIslamic();
  // Switched off, no city, or the admin has none
  const none = featuresKnown && ready && !(features.prayerTimes && prefs.enabled && prefs.cityId);
  return <KeptSpace place="strip" shows={prayer && !!city} none={none}><Strip /></KeptSpace>;
}

function Strip() {
  const { lang } = useLanguage();
  const t = islamicTranslations(lang);
  const islamic = useIslamic();
  const now = useNow();
  const { status, next } = usePrayerToday(islamic.prayer, islamic.city, islamic.prefs, now);
  if (!islamic.prayer || !islamic.city || status !== 'ready' || !next || now === null) return null;
  const nextText = fillTemplate(lang, t.strip.next, { prayer: t.prayers[next.name], time: prayerTime(lang, next.at, islamic.city.timeZone) });
  const until = untilText(lang, next.at - now);
  const city = cityName(islamic.city, lang);
  return (
    <Link
      href={`/${lang}/prayer-times`}
      className="isl-strip"
      data-testid="prayer-strip"
      aria-label={`${t.strip.label}: ${fillTemplate(lang, t.strip.line, { next: nextText, until, city })}`}
    >
      <span className="isl-strip-icon" aria-hidden="true">
        <MoonStar />
      </span>
      <span className="isl-strip-main">
        <strong>{nextText}{sep(lang)}</strong>
        {lang !== 'ar' && <Dot />}
        <span className="isl-strip-until">{until}{sep(lang)}</span>
        {lang !== 'ar' && <Dot />}
        <span className="isl-strip-city">{city}</span>
      </span>
      <ChevronRight className="isl-strip-chev" aria-hidden="true" />
    </Link>
  );
}
