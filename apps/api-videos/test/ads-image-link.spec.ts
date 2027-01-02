/**
 * The picture and the link of an ad (lib/ads; wiki AUN-ADS §4, §9): only a JPEG of the card's size is stored, without its
 * metadata; a link is followed through public addresses only, at most three redirects, and must end where the sponsor is.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AD_IMAGE, AD_IMAGE_KEY, type AdLinkCheck } from '@al-ummah/shared-types';
import { AdImageError, adImageStored, bareJpeg, storeAdImage } from '../src/lib/ads/image';
import { adOwnApps, checkAdLink } from '../src/lib/ads/link-check';
import { resolveOverHttps } from '../src/lib/agents/pull-preflight';
import { brandOfEnv } from '@al-ummah/tenancy';

/** The Images binding: writes what `draw` answers, Exif included as a real encoder may */
const images = (draw: (input: Uint8Array) => Uint8Array = () => jpeg({ exif: 'written by the encoder' })) => ({
	input: (stream: ReadableStream) => ({
		output: async () => {
			const out = draw(new Uint8Array(await new Response(stream).arrayBuffer()));
			return { response: () => new Response(out as Uint8Array<ArrayBuffer>) };
		},
	}),
});
const env = { ENVIRONMENT: 'qa', IMAGE_FOLDER: 'qa', IMAGES: images() as never };

const segment = (marker: number, body: number[]) => [0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff, ...body];
const text = (s: string) => [...Buffer.from(s)];
function jpeg(opts: { width?: number; height?: number; exif?: string; between?: string; tail?: string } = {}) {
	const { width = AD_IMAGE.width, height = AD_IMAGE.height } = opts;
	return Uint8Array.from([
		0xff, 0xd8,
		...segment(0xe0, text('JFIF\0')),
		...(opts.exif ? segment(0xe1, text(`Exif\0\0${opts.exif}`)) : []),
		...segment(0xdb, [0, 1, 2, 3]),
		...segment(0xc2, [8, height >> 8, height & 0xff, width >> 8, width & 0xff, 1, 1, 0x11, 0]),
		...segment(0xda, [1, 1, 0]), 0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56,
		...(opts.between ? segment(0xfe, text(opts.between)) : []),
		...segment(0xda, [1, 1, 0]), 0x78,
		0xff, 0xd9,
		...text(opts.tail ?? ''),
	]);
}

describe('the picture of an ad', () => {
	it('keeps the picture and nothing else', () => {
		const clean = bareJpeg(jpeg({ exif: 'GPS 30.04 31.23', between: 'Taken by someone', tail: 'PK-hidden' }))!;
		const raw = Buffer.from(clean).toString('latin1');
		for (const gone of ['Exif', 'GPS', 'Taken', 'hidden', 'JFIF']) assert.ok(!raw.includes(gone), gone);
		assert.deepEqual(clean, bareJpeg(jpeg()), 'the same picture, whatever was around it');
		// Both scans with their data are there
		assert.ok(raw.includes('\x12\xff\x00\x34\xff\xd0\x56') && raw.includes('\x78\xff\xd9'));
		assert.deepEqual(bareJpeg(clean), clean);
	});

	it('refuses what is not a whole JPEG', () => {
		const whole = jpeg();
		assert.equal(bareJpeg(whole.subarray(0, whole.length - 2)), null, 'cut off');
		assert.equal(bareJpeg(Uint8Array.from(text('<svg onload="x"/>'))), null);
		assert.equal(bareJpeg(Uint8Array.from([0xff, 0xd8, 0xff, 0xd9])), null, 'no picture in it');
		assert.equal(bareJpeg(new Uint8Array()), null);
	});

	it('stores it under its hash, and only in the size of the card', async () => {
		const put: string[] = [];
		const store = async (path: string) => !!put.push(path);
		const a = await storeAdImage(env, new Blob([jpeg({ exif: 'one' })]), store);
		const b = await storeAdImage(env, new Blob([jpeg({ exif: 'two' })]), store);
		assert.equal(a.key, b.key);
		assert.match(a.key, AD_IMAGE_KEY);
		assert.ok(a.key.startsWith('/env/qa/ads/'));
		assert.equal(new URL(a.url).pathname, a.key);
		assert.deepEqual(put, [a.key, a.key]);
		const refused = (code: string) => (e: unknown) => e instanceof AdImageError && e.code === code;
		await assert.rejects(storeAdImage(env, new Blob([jpeg({ width: 720, height: 1280 })]), store), refused('image_size'));
		await assert.rejects(storeAdImage(env, new Blob([new Uint8Array(AD_IMAGE.maxBytes + 1)]), store), refused('image_size'));
		await assert.rejects(storeAdImage(env, new Blob(['GIF89a']), store), refused('invalid_image'));
		await assert.rejects(storeAdImage(env, new Blob([jpeg()]), async () => false), refused('image_service_unavailable'));
		assert.equal(put.length, 2);
	});

	it('stores what was decoded and written again, never the file that came', async () => {
		const kept: Uint8Array[] = [];
		const store = async (_path: string, data: ReadableStream) => !!kept.push(new Uint8Array(await new Response(data).arrayBuffer()));
		const drawn = jpeg({ exif: 'GPS' });
		drawn[drawn.length - 3] = 0x55;
		const given: Uint8Array[] = [];
		await storeAdImage({ ...env, IMAGES: images((input) => (given.push(input), drawn)) as never }, new Blob([jpeg({ exif: 'mine' })]), store);
		assert.deepEqual(kept, [bareJpeg(drawn)]);
		assert.ok(!Buffer.from(given[0]!).toString('latin1').includes('mine'));
		const failing = (code?: number) => ({ ...env, IMAGES: images(() => { throw Object.assign(new Error('images'), { code }); }) as never });
		await assert.rejects(storeAdImage(failing(9412), new Blob([jpeg()]), store), (e) => e instanceof AdImageError && e.code === 'invalid_image');
		const unavailable = (e: unknown) => e instanceof AdImageError && e.code === 'image_service_unavailable' && e.status === 503;
		for (const code of [9422, 9999, undefined]) await assert.rejects(storeAdImage(failing(code), new Blob([jpeg()]), store), unavailable, 'only what is known to be the picture is called a broken picture');
		await assert.rejects(storeAdImage({ ...env, IMAGES: undefined }, new Blob([jpeg()]), store), unavailable);
		assert.equal(kept.length, 1);
	});

	it('gives up on a service that does not answer', async () => {
		const unavailable = (e: unknown) => e instanceof AdImageError && e.code === 'image_service_unavailable';
		const never = () => new Promise<never>(() => undefined);
		const silent = { input: () => ({ output: never }) } as never;
		await assert.rejects(storeAdImage({ ...env, IMAGES: silent }, new Blob([jpeg()]), async () => true, 20), unavailable, 'drawing');
		await assert.rejects(storeAdImage(env, new Blob([jpeg()]), never, 20), unavailable, 'storing');
		await assert.rejects(adImageStored(env, `/env/qa/ads/${'a1'.repeat(16)}.jpg`, never, 20), unavailable, 'looking');
	});

	it('knows only the pictures this environment stored', async () => {
		const name = `/ads/${'a1'.repeat(16)}.jpg`;
		const asked: string[] = [];
		const exists = async (path: string) => !!asked.push(path);
		const live = { ENVIRONMENT: 'production' };
		assert.equal(await adImageStored(env, `/env/qa${name}`, exists), true);
		assert.equal(await adImageStored(live, name, exists), true);
		for (const [where, key] of [[live, `/env/qa${name}`], [env, name], [env, `/env/dev${name}`], [env, '/env/qa/avatars/a.jpg'], [live, `${name}/../x`]] as const) assert.equal(await adImageStored(where, key, exists), false, key);
		assert.equal(asked.length, 2, 'the storage is not asked about the others');
		assert.equal(await adImageStored(live, name, async () => false), false, 'never uploaded');
	});
});

describe('the link of an ad', () => {
	type Answer = { status?: number; to?: string; headers?: Record<string, string> };
	const check = async (url: string, answers: Record<string, Answer>, opts: { kind?: 'sponsor' | 'own'; website?: string; dns?: Record<string, string[]>; noDns?: boolean } = {}) => {
		const asked: string[] = [];
		const result: AdLinkCheck = await checkAdLink(env, { url, website: opts.website ?? 'https://dalw.example', kind: opts.kind ?? 'sponsor' }, {
			resolve: async (host) => {
				if (opts.noDns) throw new Error('DNS status 2');
				return opts.dns?.[host] ?? ['93.184.216.34'];
			},
			fetch: (async (input: string) => {
				asked.push(input);
				const answer = answers[input];
				if (!answer) throw new Error('no answer');
				return new Response(null, { status: answer.to ? 302 : (answer.status ?? 200), headers: { ...(answer.to ? { location: answer.to } : {}), ...answer.headers } });
			}) as never,
		});
		return { result, asked };
	};
	const problem = (r: AdLinkCheck) => (r.ok === false ? r.problem : null);

	it('follows it to a page of the sponsor', async () => {
		const { result, asked } = await check('https://dalw.example/wells', { 'https://dalw.example/wells': { to: 'https://www.dalw.example/en/wells' }, 'https://www.dalw.example/en/wells': {} });
		assert.deepEqual(result, { ok: true, seen: true, finalUrl: 'https://www.dalw.example/en/wells' });
		assert.equal(asked.length, 2);
	});

	it('asks nobody when the address itself is refused', async () => {
		for (const [url, why] of [['javascript:alert(1)', 'not_https'], ['http://dalw.example/', 'not_https'], ['https://10.0.0.1/', 'not_a_domain'], ['https://bit.ly/x', 'shortener'], ['https://other.example/', 'other_domain'], ['https://dalw.example/app.apk', 'download']] as const) {
			const { result, asked } = await check(url, {});
			assert.equal(problem(result), why, url);
			assert.deepEqual(asked, []);
		}
	});

	it('refuses a redirect to another domain, a private address, a download and a chain that is too long', async () => {
		const from = 'https://dalw.example/';
		assert.equal(problem((await check(from, { [from]: { to: 'https://elsewhere.example/' }, 'https://elsewhere.example/': {} })).result), 'other_domain');
		const inside = await check(from, { [from]: { to: 'https://in.dalw.example/' }, 'https://in.dalw.example/': {} }, { dns: { 'in.dalw.example': ['93.184.216.34', '10.0.0.4'] } });
		assert.equal(problem(inside.result), 'not_public');
		assert.deepEqual(inside.asked, [from], 'the private address is never asked');
		assert.equal(problem((await check(from, { [from]: { to: 'http://dalw.example/' } })).result), 'not_public');
		assert.equal(problem((await check(from, { [from]: { to: '/setup.exe' }, 'https://dalw.example/setup.exe': {} })).result), 'download');
		assert.equal(problem((await check(from, { [from]: { headers: { 'content-disposition': 'attachment; filename=a' } } })).result), 'download');
		const long = Object.fromEntries([0, 1, 2, 3, 4].map((n) => [`https://dalw.example/${n}`, { to: `https://dalw.example/${n + 1}` }]));
		const chain = await check('https://dalw.example/0', long);
		assert.equal(problem(chain.result), 'too_many_redirects');
		assert.equal(chain.asked.length, 4, 'the link and three redirects');
		assert.equal(problem((await check(from, {}, { dns: { 'dalw.example': [] } })).result), 'not_public');
	});

	it('tells a page that is gone from a site that turns checkers away', async () => {
		const from = 'https://dalw.example/';
		assert.deepEqual((await check(from, { [from]: { status: 404 } })).result, { ok: false, problem: 'unreachable', status: 404 });
		assert.deepEqual((await check(from, {})).result, { ok: false, problem: 'unreachable', status: null });
		assert.deepEqual((await check(from, { [from]: { status: 403 } })).result, { ok: true, seen: false, finalUrl: from });
	});

	it('a name that could not be looked up is its own answer, not the sponsor\'s fault', async () => {
		const from = 'https://dalw.example/';
		assert.deepEqual(await check(from, { [from]: {} }, { noDns: true }), { result: { ok: false, problem: 'dns_failed', status: null }, asked: [] });
	});

	it('one good public answer is enough when the other lookup fails, and a private one is always refused', async () => {
		const from = 'https://dalw.example/';
		const ask = async (a: unknown, aaaa: unknown) => {
			const reply = (v: unknown) => (v === null ? new Response(null, { status: 500 }) : Response.json({ Status: 0, Answer: v }));
			return problem(await checkAdLink(env, { url: from, website: 'https://dalw.example', kind: 'sponsor' }, {
				fetch: (async (input: string) => {
					const url = new URL(input);
					return url.hostname === 'cloudflare-dns.com' ? reply(url.searchParams.get('type') === 'A' ? a : aaaa) : new Response(null, { status: 200 });
				}) as never,
			}));
		};
		const open = [{ type: 1, data: '93.184.216.34' }];
		assert.equal(await ask(open, null), null);
		assert.equal(await ask([{ type: 1, data: '10.0.0.4' }], null), 'not_public');
		assert.equal(await ask(null, null), 'dns_failed');
		assert.equal(await ask([], null), 'dns_failed');
		await assert.rejects(resolveOverHttps('dalw.example', (async (input: string) => (new URL(input).searchParams.get('type') === 'A' ? Response.json({ Status: 0, Answer: open }) : new Response(null, { status: 500 }))) as never), 'a video pull still needs both');
	});

	it('opens a store page only for our own apps', async () => {
		const own = adOwnApps(brandOfEnv(env)).androidPackages[0]!;
		const page = `https://play.google.com/store/apps/details?id=${own}`;
		assert.equal((await check(page, { [page]: {} }, { kind: 'own', website: 'https://alummahnow.net' })).result.ok, true);
		assert.equal(problem((await check(page, { [page]: {} })).result), 'store');
	});
});
