/**
 * The city catalogue (wiki E21 §3, E21-D3). The full catalogue is the bundled GeoNames file
 * (CC BY 4.0, credited on /credits); this is its shape with the first entries. The search runs on
 * the device and sends nothing; only the city id leaves it.
 */
import type { PrayerMethod } from '@al-ummah/shared-types';

export interface PrayerCity {
  id: string;
  name: { en: string; ar: string };
  country: string;
  /** Published city coordinates (never the viewer's) */
  lat: number;
  lon: number;
  timeZone: string;
}

export const PRAYER_CITIES: readonly PrayerCity[] = [
  { id: 'eg-cairo', name: { en: 'Cairo', ar: 'القاهرة' }, country: 'EG', lat: 30.0444, lon: 31.2357, timeZone: 'Africa/Cairo' },
  { id: 'eg-alexandria', name: { en: 'Alexandria', ar: 'الإسكندرية' }, country: 'EG', lat: 31.2001, lon: 29.9187, timeZone: 'Africa/Cairo' },
  { id: 'sa-makkah', name: { en: 'Makkah', ar: 'مكة المكرمة' }, country: 'SA', lat: 21.4225, lon: 39.8262, timeZone: 'Asia/Riyadh' },
  { id: 'sa-madinah', name: { en: 'Madinah', ar: 'المدينة المنورة' }, country: 'SA', lat: 24.4672, lon: 39.6111, timeZone: 'Asia/Riyadh' },
  { id: 'jo-amman', name: { en: 'Amman', ar: 'عمّان' }, country: 'JO', lat: 31.9539, lon: 35.9106, timeZone: 'Asia/Amman' },
  { id: 'gb-london', name: { en: 'London', ar: 'لندن' }, country: 'GB', lat: 51.5072, lon: -0.1276, timeZone: 'Europe/London' },
  { id: 'us-new-york', name: { en: 'New York', ar: 'نيويورك' }, country: 'US', lat: 40.7128, lon: -74.006, timeZone: 'America/New_York' },
];

/** The country default for `method=auto` (admin-editable on the server; this mirrors its seed) */
export const COUNTRY_DEFAULT_METHOD: Record<string, Exclude<PrayerMethod, 'auto'>> = {
  EG: 'egypt',
  SA: 'umm-al-qura',
  JO: 'mwl',
  GB: 'mwl',
  US: 'isna',
};

export function cityById(id: string | null | undefined): PrayerCity | null {
  return PRAYER_CITIES.find((c) => c.id === id) ?? null;
}

export function cityName(city: PrayerCity, lang: string): string {
  return lang === 'ar' ? city.name.ar : city.name.en;
}

export function resolveMethod(method: PrayerMethod, city: PrayerCity | null): Exclude<PrayerMethod, 'auto'> {
  if (method !== 'auto') return method;
  return (city && COUNTRY_DEFAULT_METHOD[city.country]) || 'mwl';
}
