/**
 * The media and the link of an ad (lib/ads; docs/features/ads.md): only a JPEG of the card's size and a short MP4 are
 * stored, without their metadata; a link is followed through public addresses only, at most three redirects, and must end
 * on the site it names.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AD_IMAGE, AD_IMAGE_KEY, AD_VIDEO, AD_VIDEO_KEY, type AdLinkCheck } from '@al-ummah/shared-types';
import { AdMediaError, bareJpeg, storeAdMedia } from '../src/lib/ads/media';
import { cleanMp4 } from '../src/lib/ads/mp4';
import { checkAdLink, storeAppName } from '../src/lib/ads/link-check';
import { resolveOverHttps } from '../src/lib/agents/pull-preflight';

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

const box = (type: string, ...parts: (number[] | Uint8Array)[]) => {
	const body = parts.flatMap((p) => [...p]);
	return [...u32(body.length + 8), ...text(type), ...body];
};
const u32 = (n: number) => [n >>> 24, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
const track = (format: string) => box('trak', box('tkhd', u32(0)), box('mdia', box('minf', box('stbl', box('stsd', u32(0), u32(1), box(format, u32(0)))))));
function mp4({ seconds = 8, tracks = ['avc1', 'mp4a'], about = '', extra = [] as number[] } = {}) {
	const note = about ? [box('udta', text(about))] : [];
	return Uint8Array.from([...box('ftyp', text('isom')), ...box('moov', box('mvhd', u32(0), u32(0), u32(0), u32(1000), u32(seconds * 1000)), ...tracks.map(track), ...note), ...box('mdat', text('frames')), ...extra]);
}
const store = (put: string[]) => async (path: string) => !!put.push(path);
const picture = (file: Uint8Array = jpeg(), video: Blob | null = null) => ({ image: new Blob([file as Uint8Array<ArrayBuffer>]), video });

describe('the media of an ad', () => {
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
		const a = await storeAdMedia(env, picture(jpeg({ exif: 'one' })), store(put));
		const b = await storeAdMedia(env, picture(jpeg({ exif: 'two' })), store(put));
		assert.deepEqual(a, b);
		assert.match(a.imageKey, AD_IMAGE_KEY);
		assert.ok(a.imageKey.startsWith('/env/qa/ads/'));
		assert.equal(a.videoKey, null);
		assert.deepEqual(put, [a.imageKey, a.imageKey]);
		const refused = (code: string) => (e: unknown) => e instanceof AdMediaError && e.code === code;
		await assert.rejects(storeAdMedia(env, picture(jpeg({ width: 720, height: 1280 })), store(put)), refused('image_size'));
		await assert.rejects(storeAdMedia(env, picture(new Uint8Array(AD_IMAGE.maxBytes + 1)), store(put)), refused('image_size'));
		await assert.rejects(storeAdMedia(env, picture(Uint8Array.from(text('GIF89a'))), store(put)), refused('invalid_image'));
		await assert.rejects(storeAdMedia(env, picture(), async () => false), refused('media_service_unavailable'));
		assert.equal(put.length, 2);
	});

	it('stores what was decoded and written again, never the file that came', async () => {
		const kept: Uint8Array[] = [];
		const keep = async (_path: string, data: ReadableStream) => !!kept.push(new Uint8Array(await new Response(data).arrayBuffer()));
		const drawn = jpeg({ exif: 'GPS' });
		drawn[drawn.length - 3] = 0x55;
		const given: Uint8Array[] = [];
		await storeAdMedia({ ...env, IMAGES: images((input) => (given.push(input), drawn)) as never }, picture(jpeg({ exif: 'mine' })), keep);
		assert.deepEqual(kept, [bareJpeg(drawn)]);
		assert.ok(!Buffer.from(given[0]!).toString('latin1').includes('mine'));
		const failing = (code?: number) => ({ ...env, IMAGES: images(() => { throw Object.assign(new Error('images'), { code }); }) as never });
		await assert.rejects(storeAdMedia(failing(9412), picture(), keep), (e) => e instanceof AdMediaError && e.code === 'invalid_image');
		const unavailable = (e: unknown) => e instanceof AdMediaError && e.code === 'media_service_unavailable' && e.status === 503;
		for (const code of [9422, 9999, undefined]) await assert.rejects(storeAdMedia(failing(code), picture(), keep), unavailable, 'only what is known to be the picture is called a broken picture');
		await assert.rejects(storeAdMedia({ ...env, IMAGES: undefined }, picture(), keep), unavailable);
		assert.equal(kept.length, 1);
	});

	it('gives up on a service that does not answer', async () => {
		const unavailable = (e: unknown) => e instanceof AdMediaError && e.code === 'media_service_unavailable';
		const never = () => new Promise<never>(() => undefined);
		const silent = { input: () => ({ output: never }) } as never;
		await assert.rejects(storeAdMedia({ ...env, IMAGES: silent }, picture(), async () => true, 20), unavailable, 'drawing');
		await assert.rejects(storeAdMedia(env, picture(), never, 20), unavailable, 'storing');
	});

	it('takes a whole H.264 MP4 of up to 15 seconds, and blanks what was written beside it', () => {
		const file = mp4({ about: '+30.0444+031.2357/ by someone' });
		const clean = cleanMp4(file);
		assert.equal(clean.problem, null);
		const raw = Buffer.from(clean.bytes!).toString('latin1');
		assert.equal(clean.bytes!.length, file.length, 'nothing in the file moves');
		for (const gone of ['udta', '+30', 'someone']) assert.ok(!raw.includes(gone), gone);
		assert.ok(raw.includes('avc1') && raw.includes('frames'));
		assert.ok(Buffer.from(file).toString('latin1').includes('someone'), 'the file that came is not touched');
		assert.equal(cleanMp4(mp4({ seconds: AD_VIDEO.maxSeconds, tracks: ['avc1'] })).problem, null, 'without sound');
		assert.equal(cleanMp4(mp4({ seconds: AD_VIDEO.maxSeconds + 1 })).problem, 'video_long');
		const whole = mp4();
		for (const [why, bad] of [
			['cut off', whole.subarray(0, whole.length - 3)],
			['something after its end', mp4({ extra: text('PK-hidden') })],
			['not an MP4', Uint8Array.from(text('<svg onload="x"/>'))],
			['no length', mp4({ seconds: 0 })],
			['HEVC', mp4({ tracks: ['hvc1', 'mp4a'] })],
			['two pictures', mp4({ tracks: ['avc1', 'avc1'] })],
			['only sound', mp4({ tracks: ['mp4a'] })],
			['in pieces', mp4({ extra: box('moof', []) })],
			['empty', new Uint8Array()],
		] as const) assert.equal(cleanMp4(bad).problem, 'invalid_video', why);
	});

	it('stores a video beside its still, and neither when one is refused', async () => {
		const put: string[] = [];
		const kept = await storeAdMedia(env, picture(jpeg(), new Blob([mp4()])), store(put));
		assert.match(kept.videoKey!, AD_VIDEO_KEY);
		assert.deepEqual(put.sort(), [kept.imageKey, kept.videoKey].sort());
		const refused = (code: string) => (e: unknown) => e instanceof AdMediaError && e.code === code && e.status === 400;
		await assert.rejects(storeAdMedia(env, picture(jpeg(), new Blob([mp4({ seconds: 40 })])), store(put)), refused('video_long'));
		await assert.rejects(storeAdMedia(env, picture(jpeg(), new Blob(['x'])), store(put)), refused('invalid_video'));
		await assert.rejects(storeAdMedia(env, picture(jpeg(), new Blob([new Uint8Array(AD_VIDEO.maxBytes + 1)])), store(put)), refused('video_size'));
		assert.equal(put.length, 2);
	});
});

describe('the link of an ad', () => {
	type Answer = { status?: number; to?: string; page?: string; headers?: Record<string, string> };
	const check = async (url: string, answers: Record<string, Answer>, opts: { dns?: Record<string, string[]>; noDns?: boolean } = {}) => {
		const asked: string[] = [];
		const result: AdLinkCheck = await checkAdLink(env, url, {
			resolve: async (host) => {
				if (opts.noDns) throw new Error('DNS status 2');
				return opts.dns?.[host] ?? ['93.184.216.34'];
			},
			fetch: (async (input: string) => {
				asked.push(input);
				const answer = answers[input];
				if (!answer) throw new Error('no answer');
				return new Response(answer.page ?? null, { status: answer.to ? 302 : (answer.status ?? 200), headers: { ...(answer.to ? { location: answer.to } : {}), ...answer.headers } });
			}) as never,
		});
		return { result, asked };
	};
	const problem = (r: AdLinkCheck) => (r.ok === false ? r.problem : null);

	it('follows it on the site it names, and the name is that site', async () => {
		const { result, asked } = await check('https://dalw.example/wells', { 'https://dalw.example/wells': { to: 'https://www.dalw.example/en/wells' }, 'https://www.dalw.example/en/wells': {} });
		assert.deepEqual(result, { ok: true, name: 'dalw.example' });
		assert.equal(asked.length, 2);
		const up = await check('https://give.dalw.example/', { 'https://give.dalw.example/': { to: 'https://dalw.example/give' }, 'https://dalw.example/give': {} });
		assert.deepEqual(up.result, { ok: true, name: 'give.dalw.example' });
	});

	it('asks nobody when the address itself is refused', async () => {
		for (const [url, why] of [['javascript:alert(1)', 'not_https'], ['http://dalw.example/', 'not_https'], ['https://10.0.0.1/', 'not_a_domain'], ['https://bit.ly/x', 'shortener'], ['https://dalw.example/app.apk', 'download']] as const) {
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
		assert.deepEqual((await check(from, { [from]: { status: 404 } })).result, { ok: false, problem: 'unreachable' });
		assert.deepEqual((await check(from, {})).result, { ok: false, problem: 'unreachable' });
		assert.deepEqual((await check(from, { [from]: { status: 403 } })).result, { ok: true, name: 'dalw.example' });
	});

	it('a name that could not be looked up is its own answer, not the page\'s fault', async () => {
		const from = 'https://dalw.example/';
		assert.deepEqual(await check(from, { [from]: {} }, { noDns: true }), { result: { ok: false, problem: 'dns_failed' }, asked: [] });
	});

	it('one good public answer is enough when the other lookup fails, and a private one is always refused', async () => {
		const from = 'https://dalw.example/';
		const ask = async (a: unknown, aaaa: unknown) => {
			const reply = (v: unknown) => (v === null ? new Response(null, { status: 500 }) : Response.json({ Status: 0, Answer: v }));
			return problem(await checkAdLink(env, from, {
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

	it('follows an app\'s page in a store only within that page, and reads the app\'s name there', async () => {
		const page = 'https://apps.apple.com/us/app/id123456789';
		const named = 'https://apps.apple.com/us/app/dalw/id123456789';
		const html = (title: string) => `<html><head><title>x</title><meta property="og:title" content="${title}"></head>`;
		assert.deepEqual((await check(page, { [page]: { to: '/us/app/dalw/id123456789' }, [named]: { page: html('\u200EDalw &amp; Wells App - App Store') } })).result, { ok: true, name: 'Dalw & Wells' });
		const ms = 'https://apps.microsoft.com/detail/9WZDNCRFHVN5';
		assert.equal((await check(ms, { [ms]: { to: ms.replace('9WZDNCRFHVN5', '9wzdncrfhvn5') }, 'https://apps.microsoft.com/detail/9wzdncrfhvn5': {} })).result.ok, true);
		// Another app, a list, another store, another site: none is asked
		for (const to of ['https://apps.apple.com/us/app/id987654321', 'https://apps.apple.com/us/charts/iphone', 'https://play.google.com/store/apps/details?id=com.dalw.wells', 'https://elsewhere.example/']) {
			const { result, asked } = await check(page, { [page]: { to }, [to]: {} });
			assert.equal(problem(result), 'store', to);
			assert.deepEqual(asked, [page]);
		}
		assert.equal(problem((await check(page, { [page]: { status: 404 } })).result), 'unreachable');
		const { result, asked } = await check('https://play.google.com/store/search?q=dalw', {});
		assert.equal(problem(result), 'store');
		assert.deepEqual(asked, []);
	});

	it('finds the name behind a megabyte of page, and uses the store\'s address when there is none', async () => {
		const play = 'https://play.google.com/store/apps/details?id=com.dalw.wells';
		const far = `<head>${'<script>x</script>'.repeat(65_000)}<meta property="og:title" content="Dalw: wells - and more - Apps on Google Play"></head>`;
		assert.ok(far.length > 1_100_000);
		assert.deepEqual((await check(play, { [play]: { page: far } })).result, { ok: true, name: 'Dalw: wells - and more' });
		for (const answer of [{}, { status: 403 }]) assert.deepEqual((await check(play, { [play]: answer })).result, { ok: true, name: 'play.google.com' });
	});

	it('keeps an app\'s name and drops the store\'s words', () => {
		for (const [title, name] of [
			['Dalw - Apps on Google Play', 'Dalw'],
			['دلو - التطبيقات على Google Play', 'دلو'],
			['Dalw - App Store', 'Dalw'],
			['Dalw - Free download and install on Windows | Microsoft Store', 'Dalw'],
			['Dalw App - Apps on Google Play', 'Dalw App'],
			['Dalw', 'Dalw'],
			['x'.repeat(200), 'x'.repeat(80)],
		] as const) assert.equal(storeAppName(title), name, title);
	});

	it('refuses a page that leads into a store: the card names the site that opens', async () => {
		const from = 'https://dalw.example/app';
		const page = 'https://play.google.com/store/apps/details?id=com.dalw.wells';
		assert.equal(problem((await check(from, { [from]: { to: page }, [page]: {} })).result), 'other_domain');
	});
});
