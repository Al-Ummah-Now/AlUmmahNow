/**
 * Prayer times and Hijri dates worked out by this Worker (wiki Epic 21; owner 2026-12-20: prefer our
 * own calculation to an outside service). Nothing leaves the Worker, so there is no provider to be
 * down, no rate limit and no terms to keep. docs/islamic-features/CONTRACT.md lists the parameters.
 *
 * The sun's position and the times come from the `adhan` library (MIT, no dependencies); this file
 * maps our method ids to its parameters and adds what it leaves out: the two-hour Umm al-Qura Isha in
 * Ramadan and the calendar day of cities near the date line. Checked against published timetables in
 * test/prayer-calculated.spec.ts.
 */
import { CalculationMethod, CalculationParameters, Coordinates, HighLatitudeRule, Madhab, PrayerTimes } from 'adhan';
import type { HijriDay, HijriParts, PrayerDay, PrayerProvider } from './aladhan';
import type { PrayerCity } from './cities';
import type { AsrMethod, PrayerMethodId } from './methods';

export const CALCULATED_PROVIDER_ID = 'calculated';

/** Above this latitude (north or south) the night is shared out in sevenths; elsewhere in halves */
export const HIGH_LATITUDE = 48;
/** Where a day has no sunrise or sunset, or the sun is too low to time Asr, this latitude is used instead */
export const POLAR_FALLBACK_LATITUDE = 65;
/** Umm al-Qura: Isha is 90 minutes after Maghrib, 120 in Ramadan */
const RAMADAN_ISHA_EXTRA_MINUTES = 30;
const RAMADAN = 9;

interface Custom {
	fajr: number;
	/** Degrees below the horizon, or minutes after Maghrib */
	isha?: number;
	ishaMinutes?: number;
	/** Degrees below the horizon, when Maghrib is later than sunset */
	maghrib?: number;
	/** Minutes added to a time */
	adjust?: Partial<Adjustments>;
}

type Adjustments = CalculationParameters['methodAdjustments'];

function custom(p: Custom): CalculationParameters {
	const params = new CalculationParameters('Other', p.fajr, p.isha ?? 0, p.ishaMinutes ?? 0, p.maghrib);
	Object.assign(params.methodAdjustments, p.adjust);
	return params;
}

/** A library method with minutes changed to what its authority publishes now */
function published(params: CalculationParameters, adjust: Partial<Adjustments>): CalculationParameters {
	Object.assign(params.methodAdjustments, adjust);
	return params;
}

/** Our method ids (methods.ts) as calculation parameters */
const METHODS: Record<PrayerMethodId, () => CalculationParameters> = {
	0: () => custom({ fajr: 16, isha: 14, maghrib: 4 }),
	1: () => CalculationMethod.Karachi(),
	2: () => CalculationMethod.NorthAmerica(),
	3: () => CalculationMethod.MuslimWorldLeague(),
	4: () => CalculationMethod.UmmAlQura(),
	// Dar al-Ifta's Cairo timetable (December 2026) has no minute added at noon
	5: () => published(CalculationMethod.Egyptian(), { dhuhr: 0 }),
	7: () => CalculationMethod.Tehran(),
	8: () => custom({ fajr: 19.5, ishaMinutes: 90 }),
	9: () => CalculationMethod.Kuwait(),
	10: () => CalculationMethod.Qatar(),
	11: () => CalculationMethod.Singapore(),
	12: () => custom({ fajr: 12, isha: 12 }),
	13: () => CalculationMethod.Turkey(),
	14: () => custom({ fajr: 16, isha: 15 }),
	15: () => CalculationMethod.MoonsightingCommittee(),
	// The 2026 UAE timetable adds one minute to Asr, not three
	16: () => published(CalculationMethod.Dubai(), { asr: 1 }),
	// Malaysia moved Fajr from 20 to 18 degrees in 2019; the minutes are e-Solat's safety margin
	17: () => custom({ fajr: 18, isha: 18, adjust: { fajr: 2, dhuhr: 3, asr: 2, maghrib: 2, isha: 2 } }),
	18: () => custom({ fajr: 18, isha: 18 }),
	19: () => custom({ fajr: 18, isha: 17 }),
	// Indonesia's ministry adds a safety margin (ihtiyat) to every time and takes it from sunrise
	20: () => custom({ fajr: 20, isha: 18, adjust: { fajr: 3, sunrise: -3, dhuhr: 4, asr: 3, maghrib: 3, isha: 3 } }),
	21: () => custom({ fajr: 19, isha: 17 }),
	22: () => custom({ fajr: 18, ishaMinutes: 77, adjust: { maghrib: 3 } }),
	23: () => custom({ fajr: 18, isha: 18, adjust: { maghrib: 5 } }),
};

const pad = (n: number) => String(n).padStart(2, '0');
const DAY_MS = 86_400_000;

// tenant-safe: a formatter, the same for everyone; made on the first use, not at the start of every instance
let hijriFormat: Intl.DateTimeFormat | undefined;
// locale-format: machine (numbers only, never shown)
const hijri = () => hijriFormat ??= new Intl.DateTimeFormat('en-u-ca-islamic-umalqura-nu-latn', { day: 'numeric', month: 'numeric', year: 'numeric', timeZone: 'UTC' });

/** The Umm al-Qura date of a Gregorian day (its published tables, 1300 to 1600 AH) */
export function ummAlQura(year: number, month: number, day: number): HijriParts {
	const parts = hijri().formatToParts(Date.UTC(year, month - 1, day, 12));
	const of = (type: string) => Number.parseInt(parts.find((p) => p.type === type)?.value ?? '', 10);
	return { day: of('day'), month: of('month'), year: of('year') };
}

/** Which calendar day an instant falls on in a time zone, counted in days */
function dayNumber(formatter: Intl.DateTimeFormat, at: Date): number {
	const parts = formatter.formatToParts(at);
	const of = (type: string) => Number(parts.find((p) => p.type === type)?.value);
	return Date.UTC(of('year'), of('month') - 1, of('day')) / DAY_MS;
}

function daysOf(month: string): { year: number; month: number; days: number } {
	const [y, m] = month.split('-').map(Number);
	return { year: y, month: m, days: new Date(Date.UTC(y, m, 0)).getUTCDate() };
}

const toMinute = (at: Date) => Math.round(at.getTime() / 60_000);

/** All six times exist and follow each other */
function inOrder(t: PrayerTimes): boolean {
	const all = [t.fajr, t.sunrise, t.dhuhr, t.asr, t.maghrib, t.isha].map(toMinute);
	return all.every((at, i) => Number.isFinite(at) && (i === 0 || at > all[i - 1]));
}

/** Whole minutes, as timetables print them (a share of the night leaves fractions) */
const iso = (at: Date) => new Date(toMinute(at) * 60_000).toISOString();

export function calculateMonth(city: Pick<PrayerCity, 'latitude' | 'longitude' | 'timeZone'>, monthKey: string, method: PrayerMethodId, asr: AsrMethod): PrayerDay[] {
	const { year, month, days } = daysOf(monthKey);
	// locale-format: machine
	const local = new Intl.DateTimeFormat('en-u-ca-gregory-nu-latn', { year: 'numeric', month: 'numeric', day: 'numeric', timeZone: city.timeZone });

	const at = (latitude: number, day: number, hijri: HijriParts, atSunset = false): PrayerTimes => {
		const params = METHODS[method]();
		if (atSunset) params.maghribAngle = 0;
		params.madhab = asr === 'hanafi' ? Madhab.Hanafi : Madhab.Shafi;
		params.highLatitudeRule = Math.abs(city.latitude) > HIGH_LATITUDE ? HighLatitudeRule.SeventhOfTheNight : HighLatitudeRule.MiddleOfTheNight;
		if (method === 4 && hijri.month === RAMADAN) params.adjustments.isha = RAMADAN_ISHA_EXTRA_MINUTES;
		return new PrayerTimes(new Coordinates(latitude, city.longitude), new Date(year, month - 1, day), params);
	};
	const timesFor = (day: number, hijri: HijriParts): PrayerTimes => {
		const times = at(city.latitude, day, hijri);
		if (inOrder(times)) return times;
		// A short night where Isha would meet a Maghrib set by angle (methods 0 and 7): Maghrib is sunset
		const sunset = at(city.latitude, day, hijri, true);
		return inOrder(sunset) ? sunset : at(Math.sign(city.latitude) * POLAR_FALLBACK_LATITUDE, day, hijri, true);
	};

	return Array.from({ length: days }, (_, i) => {
		const day = i + 1;
		const hijri = ummAlQura(year, month, day);
		let times = timesFor(day, hijri);
		// Cities whose clock is a day away from their longitude (Samoa, Kiribati): noon decides the day
		const off = dayNumber(local, times.dhuhr) - Date.UTC(year, month - 1, day) / DAY_MS;
		if (off !== 0) times = timesFor(day - off, hijri);
		return {
			date: `${year}-${pad(month)}-${pad(day)}`,
			times: { fajr: iso(times.fajr), sunrise: iso(times.sunrise), dhuhr: iso(times.dhuhr), asr: iso(times.asr), maghrib: iso(times.maghrib), isha: iso(times.isha) },
			hijri,
		};
	});
}

export function hijriMonthDays(monthKey: string): HijriDay[] {
	const { year, month, days } = daysOf(monthKey);
	return Array.from({ length: days }, (_, i) => ({ date: `${year}-${pad(month)}-${pad(i + 1)}`, hijri: ummAlQura(year, month, i + 1) }));
}

export const calculatedProvider: PrayerProvider = {
	id: CALCULATED_PROVIDER_ID,
	computed: true,
	fetchMonth: async (city, month, method, asr) => calculateMonth(city, month, method, asr),
	fetchHijriMonth: async (month) => hijriMonthDays(month),
};
