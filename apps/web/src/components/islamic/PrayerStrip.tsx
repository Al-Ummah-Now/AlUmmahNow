'use client';

/**
 * Home's prayer strip (wiki E21 §4 21.1; UNIFY §7): one line, prayer first, then how long until it
 * and the city: "Asr 2:47 PM · in 47 min · Cairo" / «العصر ٢:٤٧ م · بعد ٤٧ دقيقة · القاهرة». Only
 * with the viewer's switch on and a city chosen; it opens the prayer times page. Nothing renders
 * while the month is loading or unavailable.
 */
import { ChevronRight, MoonStar } from 'lucide-react';
import { fillTemplate, islamicTranslations } from '@al-ummah/shared-types';
import Link from '@/components/common/AppLink';
import { useLanguage } from '@/hooks/useLanguage';
import { cityName } from '@/lib/islamic/cities';
import { useIslamic, useNow, usePrayerToday } from '@/lib/islamic/useIslamic';
import { prayerTime, untilText } from './format';
import '@/theme/islamic.css';

/** The strip's own «·» (UNIFY §7 uses it in both languages); the line wraps only here */
function Dot() {
  return <span className="isl-strip-dot" aria-hidden="true">·</span>;
}

export function PrayerStrip() {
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
        <strong>{nextText}</strong>
        <Dot />
        <span className="isl-strip-until">{until}</span>
        <Dot />
        <span className="isl-strip-city">{city}</span>
      </span>
      <ChevronRight className="isl-strip-chev" aria-hidden="true" />
    </Link>
  );
}
