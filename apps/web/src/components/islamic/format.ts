import { fillTemplate, formatDurationWords, formatTime, islamicTranslations } from '@al-ummah/shared-types';

/** A prayer time in the city's zone: "2:47 PM", «٢:٤٧ م» */
export function prayerTime(lang: string, iso: string | number, timeZone: string): string {
  return formatTime(lang, typeof iso === 'number' ? iso : Date.parse(iso), { hour: 'numeric', minute: '2-digit', timeZone });
}

/** "in 47 min", «بعد ٤٧ دقيقة»; whole minutes, rounded up so it never reads "in 0 min" early */
export function untilText(lang: string, ms: number): string {
  const t = islamicTranslations(lang).strip;
  if (ms < 60_000) return t.now;
  const seconds = Math.ceil(ms / 60_000) * 60;
  const duration = formatDurationWords(lang, seconds, { unitDisplay: lang === 'ar' ? 'long' : 'short', units: 2 });
  return fillTemplate(lang, t.inDuration, { duration });
}
