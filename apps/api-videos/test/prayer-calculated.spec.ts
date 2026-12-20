/**
 * Our own prayer times and Hijri dates (lib/prayer/calculated.ts) against published timetables:
 * docs/islamic-features/test-vectors.json, the same file every app checks itself with.
 */
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { forgetFeatureSwitches, writeFeatureSwitch } from '@al-ummah/shared-types';
import { HijriMonthGet, PrayerCitiesGet, PrayerCityGet, PrayerTimesGet } from '../src/endpoints/prayer/prayerTimes';
import { calculateMonth, ummAlQura } from '../src/lib/prayer/calculated';
import { findCity } from '../src/lib/prayer/cities';
import { PRAYER_METHOD_IDS, type PrayerMethodId } from '../src/lib/prayer/methods';
import { forgetPrayerSettingsCache } from '../src/lib/prayer/settings';
import { SqliteD1 } from './search-sqlite-d1';
import { MemoryBucket, buildApp } from './helpers';

const NAMES = ['fajr', 'sunrise', 'dhuhr', 'asr', 'maghrib', 'isha'] as const;
type Times = Record<(typeof NAMES)[number], string>;
interface Vectors {
	timetables: Array<{ city: string; cityId: string; latitude: number; longitude: number; timeZone: string; method: number; asr: 'standard' | 'hanafi'; toleranceMinutes: number; days: Array<{ date: string } & Times> }>;
	hijri: Array<{ date: string; day: number; month: number; year: number }>;
}
const vectors = JSON.parse(readFileSync(join(__dirname, '../../../docs/islamic-features/test-vectors.json'), 'utf8')) as Vectors;

const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));
function clock(iso: string, timeZone: string): string {
	return new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone }).format(new Date(iso));
}
const ordered = (times: Times) => NAMES.map((n) => Date.parse(times[n])).every((at, i, all) => Number.isFinite(at) && (i === 0 || at > all[i - 1]));

describe('published timetables', () => {
	for (const table of vectors.timetables) {
		it(`${table.city}, method ${table.method}, within ${table.toleranceMinutes} min`, () => {
			for (const printed of table.days) {
				const day = calculateMonth(table, printed.date.slice(0, 7), table.method as PrayerMethodId, table.asr).find((d) => d.date === printed.date)!;
				for (const name of NAMES) {
					const ours = clock(day.times[name], table.timeZone);
					assert.ok(Math.abs(minutes(ours) - minutes(printed[name])) <= table.toleranceMinutes, `${printed.date} ${name}: printed ${printed[name]}, ours ${ours}`);
				}
			}
		});
	}

	it('the catalogue city gives the same times, within 2 minutes of its timetable', async () => {
		for (const table of vectors.timetables) {
			const city = (await findCity(table.cityId))!;
			assert.equal(city.timeZone, table.timeZone);
			const printed = table.days[0];
			const day = calculateMonth(city, printed.date.slice(0, 7), table.method as PrayerMethodId, table.asr).find((d) => d.date === printed.date)!;
			for (const name of NAMES) assert.ok(Math.abs(minutes(clock(day.times[name], city.timeZone)) - minutes(printed[name])) <= 2, `${table.city} ${name}`);
		}
	});
});

describe('calendar', () => {
	it('gives the Umm al-Qura date', () => {
		for (const v of vectors.hijri) {
			const [y, m, d] = v.date.split('-').map(Number);
			assert.deepEqual(ummAlQura(y, m, d), { day: v.day, month: v.month, year: v.year }, v.date);
		}
	});

	it('Umm al-Qura Isha is 90 minutes after Maghrib, 120 in Ramadan', async () => {
		const gap = (d: { times: Times }) => (Date.parse(d.times.isha) - Date.parse(d.times.maghrib)) / 60_000;
		const makkah = (await findCity('104515'))!;
		// 1 Ramadan 1448 is 8 February 2027
		const days = calculateMonth(makkah, '2027-02', 4, 'standard');
		assert.equal(gap(days[6]), 90);
		assert.equal(gap(days[7]), 120);
	});
});

describe('places and clocks', () => {
	const at = (latitude: number, longitude: number, timeZone: string) => ({ latitude, longitude, timeZone });

	it('follows daylight saving time', () => {
		const days = calculateMonth(at(51.5085, -0.1257, 'Europe/London'), '2026-03', 3, 'standard');
		const noon = (i: number) => minutes(clock(days[i].times.dhuhr, 'Europe/London'));
		// Clocks go forward on 29 March 2026
		assert.ok(noon(28) - noon(27) >= 59 && noon(28) - noon(27) <= 61);
	});

	it('keeps the calendar day across the date line', () => {
		for (const city of [at(-13.8333, -171.7667, 'Pacific/Apia'), at(1.9867, -157.4753, 'Pacific/Kiritimati'), at(-16.5004, 179.3769, 'Pacific/Fiji')]) {
			for (const day of calculateMonth(city, '2026-12', 3, 'standard')) {
				assert.equal(new Intl.DateTimeFormat('en-CA', { timeZone: city.timeZone }).format(new Date(day.times.dhuhr)), day.date, `${city.timeZone} ${day.date}`);
			}
		}
	});

	it('always gives six times in order, also in the far north and with any method', () => {
		for (const city of [at(69.6489, 18.9551, 'Europe/Oslo'), at(78.2186, 15.6401, 'Arctic/Longyearbyen'), at(59.22, 39.89, 'Europe/Moscow'), at(-54.8, -68.3, 'America/Argentina/Ushuaia')]) {
			for (const method of PRAYER_METHOD_IDS) {
				for (const month of ['2026-12', '2027-06']) {
					for (const day of calculateMonth(city, month, method, 'hanafi')) assert.ok(ordered(day.times), `${city.timeZone} method ${method} ${day.date} ${JSON.stringify(day.times)}`);
				}
			}
		}
	});

	it('Hanafi Asr is later than the standard one', () => {
		const cairo = at(30.0626, 31.2497, 'Africa/Cairo');
		const [standard] = calculateMonth(cairo, '2026-12', 5, 'standard');
		const [hanafi] = calculateMonth(cairo, '2026-12', 5, 'hanafi');
		assert.ok(Date.parse(hanafi.times.asr) > Date.parse(standard.times.asr));
		assert.equal(hanafi.times.maghrib, standard.times.maghrib);
	});
});

describe('the routes, with nothing configured', () => {
	beforeEach(() => {
		forgetPrayerSettingsCache();
		forgetFeatureSwitches();
	});
	afterEach(() => mock.restoreAll());

	const app = () =>
		buildApp((r) => {
			r.get('/api/prayer-times', PrayerTimesGet);
			r.get('/api/hijri', HijriMonthGet);
			r.get('/api/prayer-cities', PrayerCitiesGet);
			r.get('/api/prayer-cities/lookup', PrayerCityGet);
		}, null);
	const env = async (on: string[]) => {
		const e = { SEARCH_DB: new SqliteD1() as unknown as D1Database, global_settings: new MemoryBucket() };
		for (const key of on) await writeFeatureSwitch(e as never, { key, enabled: true, expectedVersion: 0, actorId: 'admin-1' });
		forgetFeatureSwitches();
		return e;
	};
	const month = new Date().toISOString().slice(0, 7);

	it('calculates here: no outside request, nothing stored, no outside credit', async () => {
		const outside = mock.method(globalThis, 'fetch', async () => new Response('', { status: 500 }));
		const e = await env(['prayerTimes']);
		const put = mock.method(e.global_settings, 'put');
		const res = await app().request(`/api/prayer-times?city=360630&month=${month}`, {}, e as never);
		assert.equal(res.status, 200);
		const { data } = (await res.json()) as any;
		assert.equal(data.provider, 'calculated');
		assert.equal(data.method, 5);
		assert.equal(data.hijriSource, 'UAQ');
		assert.equal(data.credits.provider, null);
		assert.equal(data.city.nameAr, 'القاهرة');
		assert.equal(data.days.length, new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).getUTCDate());
		assert.equal(outside.mock.callCount(), 0);
		assert.equal(put.mock.callCount(), 0);
	});

	it('gives Hijri dates for a video’s own month, years back, but not outside the published tables', async () => {
		const e = await env(['hijriCalendar']);
		const res = await app().request('/api/hijri?month=2015-06', {}, e as never);
		assert.equal(res.status, 200);
		// 1 Ramadan 1436 was 18 June 2015
		assert.deepEqual(((await res.json()) as any).data.days[17].hijri, { day: 1, month: 9, year: 1436 });
		assert.equal((await app().request('/api/hijri?month=1899-12', {}, e as never)).status, 400);
		assert.equal((await app().request('/api/hijri?month=2077-01', {}, e as never)).status, 400);
	});

	it('the catalogue is off with the features, then serves every city once per version', async () => {
		assert.equal((await app().request('/api/prayer-cities', {}, (await env([])) as never)).status, 404);
		forgetFeatureSwitches();
		assert.equal((await app().request('/api/prayer-cities/lookup?id=360630', {}, (await env([])) as never)).status, 404);
		const e = await env(['qibla']);
		const res = await app().request('/api/prayer-cities', {}, e as never);
		assert.equal(res.status, 200);
		assert.match(res.headers.get('content-type') ?? '', /^text\/plain/);
		const lines = (await res.text()).slice(0, -1).split('\n');
		assert.ok(lines.length > 30_000);
		assert.ok(lines.every((line) => [7, 9].includes(line.split('\t').length)));
		assert.ok(lines.includes('104515\t21.4266\t39.8256\tSA\tAsia/Riyadh\tMakkah\tمكة المكرمة'));
		const again = await app().request('/api/prayer-cities', { headers: { 'If-None-Match': `W/${res.headers.get('etag')}` } }, e as never);
		assert.equal(again.status, 304);
	});

	it('one city by id, with the method used there', async () => {
		const e = await env(['prayerTimes']);
		const { data } = (await (await app().request('/api/prayer-cities/lookup?id=745044', {}, e as never)).json()) as any;
		assert.deepEqual(data.city, { id: '745044', name: 'Istanbul', nameAr: 'اسطنبول', country: 'TR', timeZone: 'Europe/Istanbul', latitude: 41.0138, longitude: 28.9497 });
		assert.equal(data.defaultMethod, 13);
		assert.equal((await app().request('/api/prayer-cities/lookup?id=999999999', {}, e as never)).status, 400);
	});
});
