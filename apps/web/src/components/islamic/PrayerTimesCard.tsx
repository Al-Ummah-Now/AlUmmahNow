'use client';

/**
 * The prayer times page (wiki E21 §4 21.1): today's five prayers and sunrise in the chosen city,
 * the next one highlighted with its countdown, the Hijri date, the method and the provider's
 * credit, and the Qibla bearing. A live compass is offered only on a device with a motion
 * sensor (phone, tablet); desktop and TV show the number only. Errors stay inline: never invented
 * times, never alert().
 */
import { useState } from 'react';
import { Compass, ExternalLink, MapPin, MoonStar, Settings2 } from 'lucide-react';
import {
  fillTemplate,
  formatDate,
  formatHijriDate,
  formatQiblaBearing,
  islamicTranslations,
} from '@al-ummah/shared-types';
import Link from '@/components/common/AppLink';
import { MetaSep } from '@/components/ui/MetaSep';
import { useLanguage } from '@/hooks/useLanguage';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { cityName } from '@/lib/islamic/cities';
import { qiblaBearing } from '@/lib/islamic/qibla';
import { SHOWN_TIMES, useHijriFor, useIslamic, useNow, usePrayerToday } from '@/lib/islamic/useIslamic';
import { prayerTime, untilText } from './format';
import '@/theme/islamic.css';

const ALADHAN_URL = 'https://aladhan.com';

export function PrayerTimesPage() {
  const { lang, dir } = useLanguage();
  const t = islamicTranslations(lang);
  const islamic = useIslamic();
  const now = useNow();
  const { status, month, today, next } = usePrayerToday(islamic.prayer, islamic.city, islamic.prefs, now);
  const hijri = useHijriFor(islamic.hijri && !!today, today?.date ?? null, islamic.prefs.hijriShiftDays);
  const city = islamic.city;

  if (!islamic.prayer && !islamic.qibla) return null;

  const dateLine = today && city
    ? formatDate(lang, Date.parse(today.dhuhr), { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: city.timeZone })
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
        <Link href={`/${lang}/settings#islamic`} className="b b-secondary b-sm isl-settings-link" aria-label={`${t.card.settingsLink}: ${t.settings.title}`}>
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
                  const at = Date.parse(today[name]);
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
                      <time className="isl-row-time" dateTime={today[name]}>{prayerTime(lang, at, city.timeZone)}</time>
                    </li>
                  );
                })}
              </ol>
            )}
            {status === 'loading' && <div className="isl-list-skeleton" aria-hidden="true" />}
            {month && (
              <footer className="isl-credit">
                <p>{fillTemplate(lang, t.card.methodLine, { method: t.methods[month.method], asr: month.asr === 'hanafi' ? t.settings.asrHanafi : t.settings.asrStandard })}</p>
                <p>
                  <a href={ALADHAN_URL} target="_blank" rel="noopener noreferrer" className="isl-link">
                    {fillTemplate(lang, t.card.credit, { provider: t.card.provider })}
                    <ExternalLink aria-hidden="true" />
                  </a>
                  <MetaSep lang={lang} en="·" spaced />
                  <span>{t.card.calculatedNote}</span>
                </p>
              </footer>
            )}
          </section>
        )}
        {islamic.qibla && city && <QiblaCard bearing={qiblaBearing(city.lat, city.lon)} />}
      </div>
    </div>
  );
}

function QiblaCard({ bearing }: { bearing: number }) {
  const { lang } = useLanguage();
  const t = islamicTranslations(lang);
  // A phone or tablet has a motion sensor and a coarse pointer; desktop and TV show the number only
  const handheld = useMediaQuery('(pointer: coarse)');
  const [compass, setCompass] = useState<'off' | 'asking' | 'unavailable'>('off');

  const showCompass = async () => {
    setCompass('asking');
    const Orientation = (window as unknown as { DeviceOrientationEvent?: { requestPermission?: () => Promise<string> } }).DeviceOrientationEvent;
    try {
      const answer = Orientation?.requestPermission ? await Orientation.requestPermission() : 'granted';
      setCompass(answer === 'granted' ? 'off' : 'unavailable');
    } catch {
      setCompass('unavailable');
    }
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
            <button type="button" className="b b-secondary b-sm mt-3" onClick={showCompass} disabled={compass === 'asking'} data-testid="qibla-compass">
              <Compass aria-hidden="true" />
              {t.card.showCompass}
            </button>
          )}
          {compass === 'unavailable' && <p className="isl-error mt-2" role="status">{t.card.compassUnavailable}</p>}
        </div>
      </div>
    </section>
  );
}
