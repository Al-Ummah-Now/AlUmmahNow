'use client';

/**
 * Home's prayer strip (wiki E21 §4 21.1): the next prayer, its time, how long until it and the
 * city, in one line at the top of Home. Only with the viewer's switch on and a city chosen; it
 * opens the prayer times page. Nothing renders while the month is loading or unavailable.
 */
import { ChevronRight, MoonStar } from 'lucide-react';
import { fillTemplate, islamicTranslations } from '@al-ummah/shared-types';
import Link from '@/components/common/AppLink';
import { useLanguage } from '@/hooks/useLanguage';
import { cityName } from '@/lib/islamic/cities';
import { useIslamic, useNow, usePrayerToday } from '@/lib/islamic/useIslamic';
import { MetaSep } from '@/components/ui/MetaSep';
import { prayerTime, untilText } from './format';
import '@/theme/islamic.css';

export function PrayerStrip() {
  const { lang } = useLanguage();
  const t = islamicTranslations(lang);
  const islamic = useIslamic();
  const now = useNow();
  const { status, next } = usePrayerToday(islamic.prayer, islamic.city, islamic.prefs, now);
  if (!islamic.prayer || !islamic.city || status !== 'ready' || !next || now === null) return null;
  const time = prayerTime(lang, next.at, islamic.city.timeZone);
  return (
    <Link href={`/${lang}/prayer-times`} className="isl-strip" data-testid="prayer-strip" aria-label={`${t.strip.label}: ${t.prayers[next.name]} ${time}, ${untilText(lang, next.at - now)}, ${cityName(islamic.city, lang)}`}>
      <span className="isl-strip-icon" aria-hidden="true">
        <MoonStar />
      </span>
      <span className="isl-strip-text">
        <span className="isl-strip-label">{t.strip.label}</span>
        <span className="isl-strip-main">
          <strong>{fillTemplate(lang, t.strip.next, { prayer: t.prayers[next.name], time })}</strong>
          <MetaSep lang={lang} gap="6px" />
          <span className="isl-strip-until">{untilText(lang, next.at - now)}</span>
        </span>
      </span>
      <span className="isl-strip-city">{cityName(islamic.city, lang)}</span>
      <ChevronRight className="isl-strip-chev" aria-hidden="true" />
    </Link>
  );
}
