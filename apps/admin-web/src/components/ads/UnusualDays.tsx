import { AD_PLATFORM_LABELS, numberFormat, type AdResults, type AdUnusualCount } from '@al-ummah/shared-types';
import { Notice } from '@/components/content/parts';
import type { Locale } from '@/i18n/config';
import type { Translator } from '@/i18n/translate';
import { adDayList, adDayText, reportHighDays } from '@/lib/ads/results';

/** The days with unusual counts and what each was compared with, for the admin who reads the results or is about to send the report. */
export function UnusualDays({ days, t, locale }: { days: readonly AdUnusualCount[]; t: Translator; locale: Locale }) {
  if (!days.length) return null;
  const n = numberFormat(locale);
  return (
    <Notice tone="warn" testId="ad-unusual">
      <p className="font-semibold">{t('ads.unusual.title')}</p>
      <p className="mt-1">{t('ads.unusual.body')}</p>
      <ul className="mt-2 list-disc space-y-1 ps-5">
        {days.map((d) => (
          <li key={`${d.day}:${d.platform}:${d.event}`}>
            {t(`ads.unusual.${d.event}`, { day: adDayText(d.day, locale), platform: AD_PLATFORM_LABELS[d.platform][locale], count: n.format(d.count) })} {t(`ads.unusual.${d.why}`, { compared: n.format(d.compared) })}
          </li>
        ))}
      </ul>
    </Notice>
  );
}

/** Finished days whose counts are in none of the numbers. */
export function MissingDays({ days, t, locale }: { days: readonly string[]; t: Translator; locale: Locale }) {
  return days.length ? <Notice tone="warn" testId="ad-missing">{t('ads.results.missing', { days: adDayList(days, locale, t) })}</Notice> : null;
}

/** Beside the report's buttons: what the sponsor will read about those days. */
export function InReport({ results, t }: { results: AdResults; t: Translator }) {
  const count = reportHighDays(results).size;
  return count ? <p className="mt-2 text-sm text-fg-muted sm:text-end" data-testid="ad-unusual-in-report">{t('ads.unusual.inReport', { count })}</p> : null;
}
