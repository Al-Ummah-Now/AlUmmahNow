'use client';

/**
 * The prayer times page (wiki E21 §4 21.1): today's five prayers and sunrise in the chosen city,
 * the next one highlighted with its countdown, the Hijri date, the method and the provider's
 * credit, and the Qibla bearing. A live compass is offered only on a device with a coarse pointer
 * (phone, tablet); desktop and TV show the number only. Errors stay inline: never made-up times, never alert().
 */
import { useState } from 'react';
import dynamic from 'next/dynamic';
import { notFound } from 'next/navigation';
import { Compass, ExternalLink, MapPin, MoonStar, Settings2 } from 'lucide-react';
import {
  fillTemplate,
  formatDate,
  formatHijriDate,
  formatQiblaBearing,
} from '@al-ummah/shared-types';
import { islamicTranslations } from '@/lib/brand';
import Link from '@/components/common/AppLink';
import { MetaSep } from '@/components/ui/MetaSep';
import { useLanguage } from '@/hooks/useLanguage';
import { useFeatures } from '@/hooks/useFeatures';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { cityName, type PrayerCity } from '@/lib/islamic/cities';
import { askForCompass } from '@/lib/islamic/compass';
import { magneticDeclination } from '@/lib/islamic/magnetic';
import { qiblaBearing } from '@/lib/islamic/qibla';
import { SHOWN_TIMES, useHijriFor, useIslamic, useNow, usePrayerToday } from '@/lib/islamic/useIslamic';
import { prayerTime, untilText } from './format';
import '@/theme/islamic.css';

const QiblaCompass = dynamic(() => import('./QiblaCompass').then((m) => m.QiblaCompass), { ssr: false });

export function PrayerTimesPage() {
  const { lang, dir } = useLanguage();
  const t = islamicTranslations(lang);
  const islamic = useIslamic();
  const now = useNow();
  const { status, month, today, next } = usePrayerToday(islamic.prayer, islamic.city, islamic.prefs, now);
  const hijri = useHijriFor(islamic.hijri && !!today, today?.date ?? null, islamic.prefs.hijriShiftDays);
  const city = islamic.city;

  const { ready } = useFeatures();
  if (ready && !islamic.available) notFound();
  if (!islamic.ready) return null;
  if (!islamic.prayer && !islamic.qibla) {
    // Switched off, or no city yet: say so, with the way to change it. A chosen city is still being read
    if (islamic.prefs.enabled && islamic.prefs.cityId) return null;
    return (
      <div className="container mx-auto max-w-3xl px-4 py-6 md:py-8" dir={dir} data-testid="prayer-times-empty">
        <div>
          <section className="c isl-empty">
            <h1 className="isl-card-title">{t.card.title}</h1>
            <p>{islamic.prefs.enabled ? t.settings.cityNone : t.settings.offNote}</p>
            <Link href={`/${lang}/settings/islamic`} className="b b-secondary b-sm">
              <Settings2 aria-hidden="true" />
              {t.settings.title}
            </Link>
          </section>
        </div>
      </div>
    );
  }

  const dateLine = today && city
    ? formatDate(lang, Date.parse(today.times.dhuhr), { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: city.timeZone })
    : null;

  return (
    <div className="container mx-auto max-w-5xl px-4 py-6 md:py-8" dir={dir} data-testid="prayer-times-page">
      <header className="isl-page-head">
        <div className="min-w-0">
          <h1 className="isl-page-title street-plate">
            <MoonStar aria-hidden="true" />
            {t.card.title}
          </h1>
          {city && (
            <p className="isl-page-sub street-plate">
              <MapPin aria-hidden="true" />
              <span>{cityName(city, lang)}</span>
              {dateLine && (
                <>
                  <MetaSep lang={lang} en="·" gap="6px" />
                  <span>{dateLine}</span>
                </>
              )}
            </p>
          )}
          {hijri && <p className="isl-page-hijri street-plate" data-testid="prayer-hijri">{formatHijriDate(lang, hijri)}</p>}
        </div>
        <Link href={`/${lang}/settings/islamic`} className="b b-secondary b-sm isl-settings-link" aria-label={`${t.card.settingsLink}: ${t.settings.title}`}>
          <Settings2 aria-hidden="true" />
          <span className="isl-settings-label">{t.card.settingsLink}</span>
        </Link>
      </header>

      <div className="isl-layout">
        {islamic.prayer && (
          <section className="c isl-times" aria-labelledby="isl-today" data-testid="prayer-card">
            <h2 id="isl-today" className="isl-card-title">{t.card.today}</h2>
            {status === 'error' && <p className="isl-error" role="status">{t.card.unavailable}</p>}
            {status === 'ready' && today && city && (
              <ol className="isl-list">
                {SHOWN_TIMES.map((name) => {
                  const at = Date.parse(today.times[name]);
                  const isNext = next?.name === name && next.at === at;
                  const past = now !== null && at <= now && !isNext;
                  return (
                    <li key={name} className="isl-row" data-next={isNext || undefined} data-past={past || undefined} data-sunrise={name === 'sunrise' || undefined} data-testid={`prayer-${name}`}>
                      <span className="isl-row-name">{t.prayers[name]}</span>
                      {isNext && now !== null && (
                        <span className="isl-row-next">
                          {t.card.next}
                          <MetaSep lang={lang} en="·" gap="4px" />
                          {untilText(lang, at - now)}
                        </span>
                      )}
                      <time className="isl-row-time" dateTime={today.times[name]}>{prayerTime(lang, at, city.timeZone)}</time>
                    </li>
                  );
                })}
              </ol>
            )}
            {status === 'loading' && <div className="isl-list-skeleton" aria-hidden="true" />}
            {month && (
              <footer className="isl-credit">
                <p>{fillTemplate(lang, t.card.methodLine, { method: t.methods[month.method] })}</p>
                <p>
                  {month.credits.provider && (
                    <>
                      <a href={month.credits.provider.url} target="_blank" rel="noopener noreferrer" className="isl-link">
                        {fillTemplate(lang, t.card.credit, { provider: t.card.provider })}
                        <ExternalLink aria-hidden="true" />
                      </a>
                      <MetaSep lang={lang} en="·" spaced />
                    </>
                  )}
                  <span>{t.card.calculatedNote}</span>
                </p>
              </footer>
            )}
          </section>
        )}
        {islamic.qibla && city && <QiblaCard city={city} />}
      </div>
    </div>
  );
}

function QiblaCard({ city }: { city: PrayerCity }) {
  const { lang } = useLanguage();
  const t = islamicTranslations(lang);
  const bearing = qiblaBearing(city.latitude, city.longitude);
  const handheld = useMediaQuery('(pointer: coarse)');
  const [compass, setCompass] = useState<{ blocked: boolean; declination: number } | null>(null);
  // Motion access can only be asked for from the tap itself (iOS)
  const showCompass = async () => {
    const allowed = await askForCompass();
    setCompass({ blocked: !allowed, declination: magneticDeclination(city.latitude, city.longitude, new Date()) });
  };
  return (
    <section className="c isl-qibla" aria-labelledby="isl-qibla" data-testid="qibla-card">
      <h2 id="isl-qibla" className="isl-card-title">{t.card.qiblaTitle}</h2>
      <div className="isl-qibla-body">
        <span className="isl-qibla-icon" aria-hidden="true">
          <Compass />
        </span>
        <div className="min-w-0">
          <p className="isl-bearing" data-testid="qibla-bearing">{formatQiblaBearing(lang, bearing)}</p>
          <p className="isl-qibla-how">{t.card.qiblaHow}</p>
          {handheld && (
            <button type="button" className="b b-secondary b-sm mt-3" onClick={showCompass} data-testid="qibla-compass">
              <Compass aria-hidden="true" />
              {t.card.showCompass}
            </button>
          )}
          {compass && <QiblaCompass bearing={bearing} declination={compass.declination} city={cityName(city, lang)} blocked={compass.blocked} onClose={() => setCompass(null)} />}
        </div>
      </div>
    </section>
  );
}
