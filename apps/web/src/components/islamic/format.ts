import { fillTemplate, formatDurationWords, formatTime } from '@al-ummah/shared-types';
import { islamicTranslations } from '@/lib/brand';

/** A prayer time in the city's zone: "2:47 PM", «٢:٤٧ م» */
export function prayerTime(lang: string, iso: string | number, timeZone: string): string {
  return formatTime(lang, typeof iso === 'number' ? iso : Date.parse(iso), { hour: 'numeric', minute: '2-digit', timeZone });
}

/** "in 47 min", «بعد ٤٧ دقيقة»; whole minutes, rounded up so it never reads "in 0 min" early */
export function untilText(lang: string, ms: number): string {
  const t = islamicTranslations(lang).strip;
  if (ms < 60_000) return t.now;
  return fillTemplate(lang, t.inDuration, { duration: minutesText(lang, ms) });
}

/** "47 min", «٤٧ دقيقة»: whole minutes, rounded up */
function minutesText(lang: string, ms: number): string {
  return formatDurationWords(lang, Math.ceil(ms / 60_000) * 60, { unitDisplay: lang === 'ar' ? 'long' : 'short', units: 2 });
}

/** "Iftar in 25 min", «الإفطار بعد ٢٥ دقيقة» */
export function iftarText(lang: string, ms: number): string {
  return fillTemplate(lang, islamicTranslations(lang).ramadan.iftarIn, { duration: minutesText(lang, ms) });
}
