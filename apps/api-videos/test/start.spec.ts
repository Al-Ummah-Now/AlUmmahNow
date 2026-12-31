/**
 * What every new instance of the API does before its first answer (docs/operations/page-speed.md, "The start of an
 * instance"). Number and date formats are the dear part a module can hide at its top level. Counted, not timed.
 * Run: TMPDIR=<short private dir> npx tsx --conditions=import --test test/start.spec.ts
 */
import './text-modules';
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { late } from '../src/lib/late';
import { cityCatalogue, findCityIn } from '../src/lib/prayer/cities';

it('loading the API makes no number, date or name formats', async () => {
	const made: string[] = [];
	const intl = Intl as unknown as Record<string, new (...args: unknown[]) => object>;
	const names = ['NumberFormat', 'DateTimeFormat', 'PluralRules', 'DisplayNames', 'RelativeTimeFormat', 'ListFormat', 'Collator', 'Segmenter'];
	const originals = names.map((name) => intl[name]);
	names.forEach((name, i) => {
		const note = () => made.push(`${name}\n${new Error().stack?.split('\n').slice(3, 9).join('\n')}`);
		intl[name] = new Proxy(originals[i], {
			construct(target, args, self) { note(); return Reflect.construct(target, args, self); },
			apply(target, self, args) { note(); return Reflect.apply(target as never, self, args); },
		});
	});
	try {
		await import('../src/index');
	} finally {
		names.forEach((name, i) => { intl[name] = originals[i]; });
	}
	assert.deepEqual(made, [], 'Make them when they are used, not while a module loads');
	// What lower modules take from higher ones (src/lib/late.ts) is there once the API is loaded
	for (const name of ['adminInternalRouter', 'startOwnershipRebuild', 'reportActionFailed', 'releaseHelpSyncLease'] as const) assert.ok(late(name), name);
});

it('the city list is whole: every line a city, found by its id', async () => {
	const { rows } = await cityCatalogue();
	assert.equal(rows, readFileSync(new URL('../src/lib/prayer/cities.data.txt', import.meta.url), 'utf8'));
	const lines = rows.split('\n');
	assert.deepEqual([lines[0], lines.at(-1)], ['', '']);
	const cities = lines.slice(1, -1).map((line) => line.split('\t'));
	assert.ok(cities.length > 30_000, String(cities.length));
	assert.equal(new Set(cities.map(([id]) => id)).size, cities.length);
	assert.deepEqual(cities.filter((f) => f.length < 7 || !f[4] || !f[5]), []);
	assert.ok(cities.filter((f) => /^[\u0600-\u06FF]/.test(f[6])).length > 8_000);
	for (const i of [0, 1, 2, cities.length >> 1, cities.length - 1]) {
		const [id, latitude, longitude, country, timeZone, name, nameAr] = cities[i];
		assert.deepEqual(findCityIn(rows, id), { id, latitude: Number(latitude), longitude: Number(longitude), country, timeZone, name, nameAr: nameAr || null });
	}
});
