// tenant-safe file: its state is used in the browser only, where a page is one brand's
/**
 * The city catalogue (wiki E21 §3, E21-D3): every GeoNames city of 15,000 people or more, read from
 * the API only when the viewer opens the city search or uses their location. Searching and finding
 * the nearest city happen here, so what is typed and where the viewer is never leave the device;
 * only the chosen city's id does.
 */
import { formatCountryName } from '@al-ummah/shared-types';
import { getApiUrl } from '@/lib/runtime-config';

export interface PrayerCity {
  id: string;
  name: string;
  /** null when there is no known Arabic name */
  nameAr: string | null;
  /** Only in the catalogue, and only where another city in the country has the same name */
  region?: string;
  regionAr?: string;
  /** Two letters */
  country: string;
  timeZone: string;
  /** Published city coordinates, never the viewer's */
  latitude: number;
  longitude: number;
}

export interface CityRecord {
  city: PrayerCity;
  /** What `auto` uses in this city */
  defaultMethod: number;
}

export function cityName(city: PrayerCity, lang: string): string {
  return lang === 'ar' ? (city.nameAr ?? city.name) : city.name;
}

/** What tells cities of one name apart: "Egypt", "Virginia, United States", «فرجينيا، الولايات المتحدة» */
export function cityPlace(city: PrayerCity, lang: string): string {
  const region = lang === 'ar' ? (city.regionAr ?? city.region) : city.region;
  const country = formatCountryName(lang, city.country);
  return region ? `${region}${lang === 'ar' ? '، ' : ', '}${country}` : country;
}

/** Letters that people type in more than one way count as one */
function fold(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f\u0640\u064b-\u0655\u0670]/g, '')
    .replace(/ٱ/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/[ىی]/g, 'ي')
    .replace(/ک/g, 'ك')
    .replace(/[’'`ʻ-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

interface Entry {
  city: PrayerCity;
  names: string[];
}

export class CityCatalogue {
  private constructor(private readonly entries: Entry[]) {}

  /** One line per city, most people first: id, latitude, longitude, country, time zone, name, Arabic name (then region, Arabic region) */
  static parse(text: string): CityCatalogue {
    const entries: Entry[] = [];
    for (const line of text.split('\n')) {
      const [id, lat, lon, country, timeZone, name, nameAr, region, regionAr] = line.split('\t');
      if (!id || !timeZone || !name) continue;
      const names = [fold(name)];
      if (nameAr) {
        const ar = fold(nameAr);
        names.push(ar);
        // «قاهرة» finds «القاهرة»
        if (ar.startsWith('ال')) names.push(ar.slice(2));
      }
      entries.push({ city: { id, latitude: Number(lat), longitude: Number(lon), country, timeZone, name, nameAr: nameAr || null, ...(region ? { region } : {}), ...(regionAr ? { regionAr } : {}) }, names });
    }
    return new CityCatalogue(entries);
  }

  get size(): number {
    return this.entries.length;
  }

  /** Names that start with the query first, then names with a word that does; larger cities first */
  search(query: string, limit = 6): PrayerCity[] {
    const q = fold(query);
    if (!q) return [];
    const starts: PrayerCity[] = [];
    const within: PrayerCity[] = [];
    for (const { city, names } of this.entries) {
      if (names.some((n) => n.startsWith(q))) {
        starts.push(city);
        if (starts.length === limit) break;
      } else if (within.length < limit && names.some((n) => n.includes(` ${q}`) || n.includes(` ال${q}`))) within.push(city);
    }
    return [...starts, ...within].slice(0, limit);
  }

  nearest(latitude: number, longitude: number): PrayerCity | null {
    const rad = Math.PI / 180;
    let best: PrayerCity | null = null;
    let least = Infinity;
    for (const { city } of this.entries) {
      const dLat = (city.latitude - latitude) * rad;
      const dLon = (city.longitude - longitude) * rad;
      const h = Math.sin(dLat / 2) ** 2 + Math.cos(latitude * rad) * Math.cos(city.latitude * rad) * Math.sin(dLon / 2) ** 2;
      if (h < least) {
        least = h;
        best = city;
      }
    }
    return best;
  }
}

let catalogue: Promise<CityCatalogue> | null = null;

/** Read once for the page's life; a failed read is asked again next time */
export function loadCatalogue(): Promise<CityCatalogue> {
  if (!catalogue) {
    const request = fetch(`${getApiUrl()}/api/v1/prayer-cities`, { credentials: 'omit' }).then(async (res) => {
      if (!res.ok) throw new Error(`prayer_cities_${res.status}`);
      return CityCatalogue.parse(await res.text());
    });
    catalogue = request;
    request.catch(() => {
      catalogue = null;
    });
  }
  return catalogue;
}

const RECORD_KEY = 'aun:islamic:city:v1';
const lookups = new Map<string, Promise<CityRecord>>();

/** The last city used on this device, so Home can draw its strip without waiting for the lookup */
export function storedCity(id: string): CityRecord | null {
  try {
    const record = JSON.parse(window.localStorage.getItem(RECORD_KEY) ?? 'null') as CityRecord | null;
    return record?.city?.id === id && record.city.timeZone ? record : null;
  } catch {
    return null;
  }
}

/** One city by id, with the method used there; kept for the page's life and on the device */
export function lookupCity(id: string): Promise<CityRecord> {
  let hit = lookups.get(id);
  if (!hit) {
    hit = fetch(`${getApiUrl()}/api/v1/prayer-cities/lookup?id=${encodeURIComponent(id)}`, { credentials: 'omit' }).then(async (res) => {
      if (!res.ok) throw new Error(`prayer_city_${res.status}`);
      const { data } = (await res.json()) as { data: CityRecord };
      try {
        window.localStorage.setItem(RECORD_KEY, JSON.stringify(data));
      } catch {
        // Private mode: kept for this page only
      }
      return data;
    });
    lookups.set(id, hit);
    hit.catch(() => lookups.delete(id));
  }
  return hit;
}
