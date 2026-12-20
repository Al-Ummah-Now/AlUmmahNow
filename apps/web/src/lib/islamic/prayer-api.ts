/**
 * The anonymous prayer and Hijri months (wiki E21 §3, §5.2). Only the city id, the month, the
 * method and Asr leave the device: no Authorization header, no cookies, no coordinates. A month
 * read once is kept for the page's life; the device picks the day itself.
 */
import { dateTimeFormat, type AsrMethod, type HijriParts, type PrayerMethod, type PrayerName } from '@al-ummah/shared-types';
import { getApiUrl } from '@/lib/runtime-config';

export type PrayerInstants = Record<PrayerName, string>;

export interface PrayerDay extends PrayerInstants {
  /** YYYY-MM-DD in the city's time zone */
  date: string;
  hijri: HijriParts;
}

export interface PrayerMonth {
  city: { id: string; timeZone: string };
  method: Exclude<PrayerMethod, 'auto'>;
  asr: AsrMethod;
  provider: string;
  hijriSource: string;
  stale: boolean;
  days: PrayerDay[];
}

export interface HijriMonth {
  days: Array<{ date: string; hijri: HijriParts }>;
}

const cache = new Map<string, Promise<unknown>>();

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(`${getApiUrl()}${path}`, { credentials: 'omit', cache: 'default' });
  if (!res.ok) throw new Error(`prayer_api_${res.status}`);
  const body = (await res.json()) as { result?: T } & T;
  return (body.result ?? body) as T;
}

function once<T>(key: string, load: () => Promise<T>): Promise<T> {
  let hit = cache.get(key) as Promise<T> | undefined;
  if (!hit) {
    hit = load();
    cache.set(key, hit);
    // A failed read is asked again next time
    hit.catch(() => cache.delete(key));
  }
  return hit;
}

export function fetchPrayerMonth(cityId: string, month: string, method: PrayerMethod, asr: AsrMethod): Promise<PrayerMonth> {
  const q = new URLSearchParams({ city: cityId, month, method, asr });
  return once(`p:${q}`, () => getJson<PrayerMonth>(`/api/v1/prayer-times?${q}`));
}

export function fetchHijriMonth(month: string): Promise<HijriMonth> {
  return once(`h:${month}`, () => getJson<HijriMonth>(`/api/v1/hijri?month=${encodeURIComponent(month)}`));
}

/** YYYY-MM-DD of an instant in a time zone (machine use, not shown) */
export function dayKey(at: Date | number, timeZone: string): string {
  // locale-format: machine
  const parts = dateTimeFormat('en', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** The day key `offset` days from `key` (calendar arithmetic in UTC, zone-free) */
export function shiftDay(key: string, offset: number): string {
  const d = new Date(`${key}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}
