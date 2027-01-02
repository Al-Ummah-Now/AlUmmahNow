/** The team's page about blurred women beside its cases: the three lists, their numbers, and "Try again". */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CHECK_LEAST_A_SECOND, CHECK_START_SECONDS, forgetFeatureSwitches, longestToCheck, projectVideo, WOMEN_STOPPED, writeFeatureSwitch } from '@al-ummah/shared-types';
import { LEAST_A_SECOND, START_SECONDS } from '../../blur-check/src/videos';
import { createBlurCorrectionsInternalRouter } from '../src/endpoints/media/blurCorrectionsInternal';
import { forgetBlurWomen } from '../src/lib/blur-women';
import { forgetNoVideo } from '../src/lib/media/blur-guard';
import { clearOwnerCache } from '../src/middleware/bunny-signing';
import { caseFor, decideCorrection, listCorrections, readCorrection, requestCorrection } from '../src/lib/media/blur-corrections';
import { blurOverview, listFiles, tryAgain, type ListName, type ListPlace } from '../src/lib/media/blur-lists';
import { greyUrl } from '../src/lib/media/picture-blur';
import { contentOf } from '../src/lib/media/video-blur-answer';
import { askAsOwner, MemoryBucket, MemoryQueue, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const NOW = Date.parse('2027-01-20T12:00:00Z');
const FIRST = { limit: 30 };
const BUDGET = { month: '2027-01', limit: 23, spent: 16.1, reserved: 0, videoSeconds: 7200, reachedAt: '2027-01-19T00:00:00.000Z' };

beforeEach(() => {
	forgetFeatureSwitches();
	forgetBlurWomen();
});

async function setup(on = true) {
	const db = new SqliteD1();
	const asked: { url: string; key: string | null }[] = [];
	const env = {
		videos: new MemoryBucket(), channels: new MemoryBucket(), global_settings: new MemoryBucket(), SEARCH_DB: db, MEDIA: new MemoryBucket(), MEDIA_PRIVATE: new MemoryBucket(), TRANSCODE_QUEUE: new MemoryQueue(), queue: new MemoryQueue(),
		MEDIA_PUBLIC_HOST: 'media.qa.alummahnow.net', MEDIA_SIGN_KEY: 'sign', ENVIRONMENT: 'production', INTERNAL_API_KEY: 'k',
		MEDIA_WORKER: { fetch: async (url: string, init?: RequestInit) => { asked.push({ url, key: new Headers(init?.headers).get('x-api-key') }); return Response.json(BUDGET); } },
	} as any;
	const turn = async (enabled: boolean, expectedVersion: number) => {
		await writeFeatureSwitch(env, { key: 'blurWomen', enabled, expectedVersion, actorId: 'usr_admin1', currentStored: !enabled });
		forgetFeatureSwitches();
		forgetBlurWomen();
	};
	if (on) await turn(true, 0);
	const run = (sql: string, ...values: unknown[]) => db.db.prepare(sql).run(...(values as string[]));
	/** A public video whose encode is ready; with `state`, one the queue knows */
	const video = async (id: string, state?: string, { thumbnailUrl, ...more }: Record<string, unknown> = {}) => {
		const record = { id, userId: 'u1', channelId: 'ch1', title: `T ${id}`, visibility: 'public', isPublic: true, uploadStatus: 'ready', r2: { status: 'ready', jobId: `e-${id}`, rev: 'aaaaaaaa11111111', access: 'pub' } };
		await env.videos.put(id, JSON.stringify(record));
		run('INSERT INTO search_videos (id, visible, views, created_at, channel_id, payload) VALUES (?, 1, 0, ?, ?, ?)', id, NOW, 'ch1', JSON.stringify({ id, title: `T ${id}`, titleLocalized: { ar: `ع ${id}` }, thumbnailUrl }));
		run("INSERT INTO media_jobs (video_id, job_id, status, access, queued_at, updated_at, duration_seconds) VALUES (?, ?, 'ready', 'pub', 'x', 'x', 60)", id, `e-${id}`);
		if (!state) return;
		const row = { video_id: id, source: contentOf(record as never), state, encode_job: `e-${id}`, seconds: 60, created_at: 1, updated_at: 1, ...more } as Record<string, unknown>;
		run(`INSERT INTO video_blur (${Object.keys(row).join()}) VALUES (${Object.keys(row).map(() => '?').join()})`, ...Object.values(row));
	};
	let revs = 0;
	const picture = (path: string, state: string, { owner = 'u1', channel = null as string | null, kind = 'post_image', at = 1 } = {}) => {
		const rev = (++revs).toString(16).padStart(16, '0');
		const women = state === 'women';
		run('INSERT INTO picture_blur (path, state, clear, clear_rev, ext, shown_rev, shown_ext, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', path, state, women ? 'private' : 'public', rev, 'jpg', women ? `c${rev.slice(1)}` : null, women ? 'jpg' : null, at, at);
		run('INSERT INTO image_owners (path, kind, owner_id, channel_id, created_at) VALUES (?, ?, ?, ?, ?)', path, kind, owner, channel, '2026-12-01T00:00:00.000+00:00');
	};
	const named = (kind: string, id: string, title: string | null, handle: string | null = null) => run('INSERT INTO content_ownership (kind, id, owner_id, admin_title, handle) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET admin_title = excluded.admin_title', kind, id, 'u1', title, handle);
	const takedown = (kind: string, id: string) => run("INSERT INTO admin_jobs (id, kind, target_kind, target_id, status, actor_id, created_at, updated_at) VALUES (?, 'csam.contain', ?, ?, 'running', 'admin', 'x', 'x')", `j-${id}`, kind, id);
	const list = async (name: ListName) => (await listFiles(env, name, FIRST, NOW)).items;
	const ids = async (name: ListName) => (await list(name)).map((i) => i.subject);
	return { env, asked, run, turn, video, picture, named, takedown, list, ids };
}
const off = (error: { code?: string }) => error.code === 'off';

describe('the lists', () => {
	it('each file is in the one it belongs to, and the numbers are those of the lists', async () => {
		const s = await setup();
		await s.video('new');
		await s.video('z-first', 'waiting', { rank: 1 });
		await s.video('checking', 'checking', { next_at: NOW + 1000 });
		await s.video('later', 'waiting', { next_at: NOW + 1000 });
		await s.video('making', 'making');
		await s.video('clear', 'done', { checked_at: 5 });
		await s.video('blurred', 'done', { checked_at: 5, rev: 'r', places: 'p' });
		await s.video('failed', 'failed');
		await s.video('long', 'long', { seconds: 90_000 });
		s.picture('/w.jpg', 'waiting');
		s.picture('/n.jpg', 'none');
		s.picture('/b.jpg', 'women');
		s.picture('/f.jpg', 'failed');
		assert.deepEqual((await s.ids('waiting')).sort(), ['/w.jpg', 'checking', 'later', 'making', 'new', 'z-first']);
		assert.equal((await s.ids('waiting'))[0], 'z-first', 'what the team waits for before all');
		assert.deepEqual((await s.ids('blurred')).sort(), ['/b.jpg', 'blurred']);
		assert.deepEqual((await s.ids('failed')).sort(), ['/f.jpg', 'failed', 'long']);
		await requestCorrection(s.env, { kind: 'picture', subject: '/n.jpg', userId: 'u1', want: 'blur' }, NOW);
		const id = await caseFor(s.env, 'picture', '/b.jpg', NOW);
		await decideCorrection(s.env, { id, actorId: 'mod', decision: 'keep', version: 1 }, NOW);
		const overview = await blurOverview(s.env, NOW);
		assert.deepEqual(overview.counts, { open: 1, failed: 3, waiting: 6, blurred: 2, decided: 1 });
		assert.equal(overview.checked, 4, 'two videos and two pictures');
	});
	it('a video whose version is being made says so', async () => {
		const s = await setup();
		await s.video('making', 'making');
		await s.video('new');
		assert.deepEqual(Object.fromEntries((await s.list('waiting')).map((i) => [i.subject, i.reason])), { making: 'making', new: null });
	});
	it('says why one was given up', async () => {
		const s = await setup();
		await s.video('long', 'long');
		await s.video('check', 'failed', { error: 'x' });
		await s.video('version', 'failed', { places: 'p', error: 'x' });
		await s.video('marks', 'failed', { decided_json: '{}' });
		await s.video('stopped', 'failed', { places: 'p', error: WOMEN_STOPPED });
		s.picture('/f.jpg', 'failed');
		assert.deepEqual(Object.fromEntries((await s.list('failed')).map((i) => [i.subject, i.reason])), { long: 'long', check: 'check', version: 'version', marks: 'version', stopped: 'stopped', '/f.jpg': 'check' });
	});
	it('goes on page by page, each file once', async () => {
		const s = await setup();
		for (let i = 0; i < 35; i++) s.picture(`/p${i}.jpg`, 'failed', { at: 1 + (i % 3) });
		const [first, second] = [await listFiles(s.env, 'failed', FIRST, NOW), await listFiles(s.env, 'failed', { limit: 30, after: (await listFiles(s.env, 'failed', FIRST, NOW)).next! }, NOW)];
		assert.deepEqual([first.items.length, second.items.length, first.total], [30, 5, 35]);
		assert.equal(new Set([...first.items, ...second.items].map((i) => i.subject)).size, 35);
		assert.equal(first.items[0]!.at, 3, 'the newest first');
		assert.deepEqual([second.next, first.withheld], [null, false]);
	});
	it('one that leaves the list while it is read moves no other out of it', async () => {
		const s = await setup();
		for (let i = 0; i < 6; i++) await s.video(`v${i}`, 'failed', { error: 'x', updated_at: 1 + (i % 2) });
		const first = await listFiles(s.env, 'failed', { limit: 3 }, NOW);
		for (const { subject } of first.items.slice(0, 2)) assert.equal(await tryAgain(s.env, 'video', subject, NOW), 'waiting');
		const second = await listFiles(s.env, 'failed', { limit: 3, after: first.next! }, NOW);
		assert.deepEqual([...first.items, ...second.items].map((i) => i.subject).sort(), ['v0', 'v1', 'v2', 'v3', 'v4', 'v5']);
		// By rank before the time, and a picture's path is in no address
		await s.video('old', 'waiting', { rank: 1, created_at: 1 });
		s.picture('/secret/w.jpg', 'waiting', { at: NOW + 9 });
		s.picture('/secret/x.jpg', 'waiting', { at: NOW + 8 });
		const seen: string[] = [];
		for (let after: ListPlace | undefined; ; ) {
			const page = await listFiles(s.env, 'waiting', { limit: 1, after }, NOW);
			seen.push(...page.items.map((i) => i.subject));
			if (!page.next) break;
			assert.ok(!JSON.stringify(page.next).includes('secret'));
			after = page.next;
		}
		assert.equal(new Set(seen).size, seen.length);
		assert.equal(seen.length, (await listFiles(s.env, 'waiting', FIRST, NOW)).total);
		assert.equal(seen[3], '/secret/w.jpg', 'after the three that the team waits for');
	});
	it('a file is in exactly one list, whatever became of its encode, and the numbers say the same', async () => {
		const s = await setup();
		const states: [string, Record<string, unknown>][] = [['waiting', {}], ['waiting', { rank: 1 }], ['waiting', { next_at: NOW + 1 }], ['checking', { next_at: NOW + 1 }], ['checking', { next_at: NOW - 1 }], ['making', {}], ['failed', {}], ['failed', { places: 'p' }], ['long', {}], ['done', { checked_at: 5, rev: 'r' }], ['done', { checked_at: 5 }]];
		for (const [job, status] of [['', 'ready'], ['older', 'ready'], ['older', 'transcoding'], ['', 'transcoding']]) for (const [i, [state, more]] of states.entries()) {
			const id = `${state}${i}-${job || 'same'}-${status}`;
			await s.video(id, state, { ...more, ...(job ? { encode_job: job } : {}) });
			s.run('UPDATE media_jobs SET status = ? WHERE video_id = ?', status, id);
		}
		const lists = { failed: await s.ids('failed'), waiting: await s.ids('waiting'), blurred: await s.ids('blurred') };
		const all = Object.values(lists).flat();
		assert.equal(new Set(all).size, all.length, 'none twice');
		const nowhere = (s.env.SEARCH_DB.db.prepare('SELECT video_id AS id FROM video_blur').all() as { id: string }[]).map((r) => r.id).filter((id) => !all.includes(id));
		assert.deepEqual(nowhere.sort(), ['done10-older-transcoding', 'done10-same-ready', 'done10-same-transcoding'], 'only where the check found nobody');
		for (const id of ['failed6-older-ready', 'long8-older-ready', 'done9-older-ready', 'done10-older-ready']) assert.ok(lists.waiting.includes(id), `${id}: the new encode is looked at first`);
		for (const id of ['failed6-older-transcoding', 'long8-older-transcoding']) assert.ok(lists.failed.includes(id), id);
		const { counts } = await blurOverview(s.env, NOW);
		assert.deepEqual([counts.failed, counts.waiting, counts.blurred], [lists.failed.length, lists.waiting.length, lists.blurred.length]);
	});
	it('a video that is not public is in line only while the team waits for it, or it is being worked on', async () => {
		const s = await setup();
		for (const [id, state, more] of [['left', 'waiting', {}], ['asked', 'waiting', { rank: 1 }], ['now', 'checking', { next_at: NOW + 1 }], ['later', 'waiting', { rank: 1, next_at: NOW + 1 }]] as const) await s.video(id, state, more);
		s.run('UPDATE search_videos SET visible = 0');
		assert.deepEqual((await s.ids('waiting')).sort(), ['asked', 'later', 'now']);
	});
	it('what is under a takedown, or deleted, is in none and is not counted', async () => {
		const s = await setup();
		for (const id of ['held', 'gone', 'kept']) await s.video(id, 'failed');
		s.takedown('video', 'held');
		s.named('video', 'gone', null);
		s.run("UPDATE content_ownership SET is_deleted = 1 WHERE id = 'gone'");
		s.picture('/held.jpg', 'failed', { owner: 'u9' });
		s.picture('/channel.jpg', 'women', { channel: 'ch9' });
		s.takedown('user', 'u9');
		s.takedown('channel', 'ch9');
		assert.deepEqual(await s.ids('failed'), ['kept']);
		assert.deepEqual(await s.ids('blurred'), []);
		assert.deepEqual((await blurOverview(s.env, NOW)).counts, { open: 0, failed: 1, waiting: 0, blurred: 0, decided: 0 });
		await askAsOwner(s.env, 'kept', 'u2', () => requestCorrection(s.env, { kind: 'video', subject: 'kept', userId: 'u2', want: 'blur' }, NOW));
		assert.equal((await blurOverview(s.env, NOW)).counts.open, 1);
		s.takedown('video', 'kept');
		assert.equal((await blurOverview(s.env, NOW)).counts.open, 0, 'its case is not counted either');
	});
	it('a picture goes with the video whose cover it is, and with a case that names only the picture', async () => {
		const s = await setup();
		const failed: string[] = [];
		for (const folder of ['/pub/thumbs/', '/thumbnails/', '/env/qa/thumbnails/']) for (const video of ['held', 'gone', 'kept']) {
			const path = `${folder}${video}/${folder.length}.jpg`;
			s.picture(path, 'failed', { kind: 'video_thumbnail' });
			if (video === 'kept') failed.push(path);
		}
		s.picture('/named.jpg', 'failed');
		s.picture('/other.jpg', 'failed');
		s.takedown('video', 'held');
		s.named('video', 'gone', null);
		s.run("UPDATE content_ownership SET is_deleted = 1 WHERE id = 'gone'");
		const named = (status: string, path: string) => s.run("INSERT INTO admin_jobs (id, kind, target_kind, target_id, status, actor_id, created_at, updated_at, params) VALUES (?, 'csam.contain', 'post', 'x', ?, 'admin', 'x', 'x', ?)", path, status, JSON.stringify({ resolution: { imagePath: path } }));
		named('running', '/named.jpg');
		named('succeeded', '/other.jpg');
		const page = await listFiles(s.env, 'failed', FIRST, NOW);
		assert.deepEqual(page.items.map((i) => i.subject).sort(), [...failed, '/other.jpg'].sort());
		assert.deepEqual([page.total, page.withheld, (await blurOverview(s.env, NOW)).counts.failed], [4, false, 4], 'nothing is counted that is not shown');
	});
	it('what is closed to who asks is in no list, no number and no page, and nothing says so', async () => {
		const s = await setup();
		for (const id of ['a', 'b', 'c', 'closed']) await s.video(id, 'failed');
		s.picture('/pub/thumbs/closed/1.jpg', 'failed', { kind: 'video_thumbnail' });
		s.picture('/thumbnails/a/1.jpg', 'failed', { kind: 'video_thumbnail' });
		s.picture('/post.jpg', 'failed', { channel: 'ch9' });
		s.picture('/avatar.jpg', 'failed', { channel: 'ch9', kind: 'channel_avatar' });
		s.picture('/me.jpg', 'failed', { owner: 'u9', channel: 'ch9', kind: 'profile_avatar' });
		s.run("INSERT INTO picture_blur (path, state, clear, clear_rev, ext, created_at, updated_at) VALUES ('/nobodys.jpg', 'failed', 'public', 'ffffffffffffffff', 'jpg', 1, 1)");
		for (const id of ['a', 'closed']) await askAsOwner(s.env, id, 'u2', () => requestCorrection(s.env, { kind: 'video', subject: id, userId: 'u2', want: 'blur' }, NOW));
		const without = ['video:closed', 'post_image:ch9', 'profile_avatar:u9', 'channel_avatar:other'];
		const ask = async (path: string, body?: object) => ((await (await createBlurCorrectionsInternalRouter().request(path, body && { method: 'POST', body: JSON.stringify(body) }, s.env)).json()) as any).result;
		const seen: string[] = [];
		for (let cursor: string | null = ''; cursor !== null;) {
			const page = await ask(`/files?list=failed&limit=2${cursor && `&cursor=${cursor}`}`, { without });
			assert.deepEqual([page.total, page.withheld], [6, false]);
			assert.ok(page.items.length === 2, 'every page is full');
			seen.push(...page.items.map((i: any) => i.subject));
			cursor = page.cursor;
		}
		assert.deepEqual(seen.sort(), ['/avatar.jpg', '/nobodys.jpg', '/thumbnails/a/1.jpg', 'a', 'b', 'c']);
		const cases = await ask('/list?status=open', { without });
		assert.deepEqual([cases.items.map((i: any) => i.subject), cases.withheld], [['a'], false]);
		const { counts } = await ask('/overview', { without });
		assert.deepEqual([counts.open, counts.failed], [1, 6]);
		for (const [path, key] of [['/files?list=failed', 'total'], ['/overview', 'counts']] as const) assert.deepEqual((await ask(path, { without: [] }))[key], (await ask(path))[key]);
		assert.deepEqual([(await ask('/overview')).counts.failed, (await ask('/list', { without: [] })).items.length], [10, 2]);
		for (const path of ['/list', '/files?list=failed', '/overview']) assert.equal((await createBlurCorrectionsInternalRouter().request(path, { method: 'POST', body: '{}' }, s.env)).status, 400, `${path}: one that does not say what is closed gets nothing`);
	});
	it('tells what reviews can name a file by, of a case too', async () => {
		const s = await setup();
		await s.video('v1', 'done', { checked_at: 5 });
		await askAsOwner(s.env, 'v1', 'u2', () => requestCorrection(s.env, { kind: 'video', subject: 'v1', userId: 'u2', want: 'blur' }, NOW));
		const id = s.env.SEARCH_DB.db.prepare('SELECT id FROM blur_cases').get().id;
		s.picture('/post.jpg', 'none', { channel: 'ch9' });
		s.picture('/me.jpg', 'none', { owner: 'u9', kind: 'profile_cover' });
		s.picture('/env/qa/thumbnails/v1/1.jpg', 'none', { kind: 'video_thumbnail' });
		const ask = async (query: Record<string, string>) => { const res = await createBlurCorrectionsInternalRouter().request(`/about?${new URLSearchParams(query)}`, undefined, s.env); return [res.status, ((await res.json()) as any).result]; };
		assert.deepEqual(await ask({ id }), [200, { kind: 'video', subject: 'v1', about: ['video:v1'] }]);
		const about = async (subject: string) => (await ask({ kind: 'picture', subject }))[1].about;
		assert.deepEqual([await about('/post.jpg'), await about('/me.jpg'), await about('/env/qa/thumbnails/v1/1.jpg'), await about('/unknown.jpg')], [['post_image:ch9'], ['profile_cover:u9'], ['video:v1'], []]);
		assert.deepEqual([(await ask({ id: 'none' }))[0], (await ask({}))[0]], [404, 400]);
	});
	it('a takedown that is only on the record keeps the video off the page, which says that something is missing', async () => {
		const s = await setup();
		for (const id of ['held', 'kept']) await s.video(id, 'failed');
		assert.equal((await listFiles(s.env, 'failed', FIRST, NOW)).withheld, false);
		for (const id of ['held', 'kept']) await askAsOwner(s.env, id, 'u2', () => requestCorrection(s.env, { kind: 'video', subject: id, userId: 'u2', want: 'blur' }, NOW));
		assert.equal((await listCorrections(s.env, 'open')).withheld, false);
		const held = JSON.parse(await (await s.env.videos.get('held')).text());
		await s.env.videos.put('held', JSON.stringify({ ...held, csamTakedown: { at: 'x' } }));
		const page = await listFiles(s.env, 'failed', FIRST, NOW);
		assert.deepEqual([page.items.map((i) => i.subject), page.withheld], [['kept'], true]);
		const cases = await listCorrections(s.env, 'open');
		assert.deepEqual([cases.items.map((i) => i.subject), cases.withheld], [['kept'], true]);
		assert.ok(!/csam|takedown|held"/.test(JSON.stringify([page, cases]).replaceAll('withheld', '')), 'and not what, or why');
	});
	it('a picture that may not be shown yet is the grey one', async () => {
		const s = await setup();
		s.picture('/b.jpg', 'women');
		s.run("UPDATE picture_blur SET shown_rev = NULL, shown_ext = NULL");
		const [one] = await s.list('blurred');
		assert.ok(one!.image && !one!.image.includes('b.jpg'), String(one!.image));
		assert.equal(one!.image, await greyUrl(s.env));
	});
	it('names each file, and gives only the picture that everybody sees', async () => {
		const s = await setup();
		s.named('channel', 'ch1', 'Masjid An-Nur');
		s.named('profile', 'u1', null, 'yusuf');
		await s.video('v1', 'done', { rev: 'r', places: 'p', thumbnailUrl: 'https://media.qa.alummahnow.net/pub/thumbs/v1/t.jpg' });
		s.picture('/pub/thumbs/v1/t.jpg', 'women', { kind: 'video_thumbnail', channel: 'ch1' });
		s.picture('/me.jpg', 'women', { kind: 'profile_avatar' });
		const by = Object.fromEntries((await s.list('blurred')).map((i) => [i.subject, i]));
		const { title, titleLocalized, channelName, image } = by.v1!;
		assert.deepEqual([title, titleLocalized, channelName], ['T v1', { ar: 'ع v1' }, 'Masjid An-Nur']);
		assert.match(image!, /^https:\/\/media\.qa\.alummahnow\.net\/pub\/pictures\/c0/, 'the blurred copy of its thumbnail');
		assert.deepEqual([by['/me.jpg']!.pictureKind, by['/me.jpg']!.ownerName, by['/me.jpg']!.channelName], ['profile_avatar', 'yusuf', null]);
		assert.match(by['/me.jpg']!.image!, /\/pub\/pictures\/c0/);
		assert.equal(by['/pub/thumbs/v1/t.jpg']!.channelName, 'Masjid An-Nur');
	});
});

describe('the cover of a video', () => {
	const ID = '912859ed-e618-4d04-8438-874a74a251dd';
	const GUID = 'b12859ed-e618-4d04-8438-874a74a251dd';
	const [CLEAR, BLURRED] = ['aaaaaaaa11111111', 'cccccccc33333333'];
	const BUNNY = 'vz-cb79844a-c5d.b-cdn.net';
	const covers = {
		'an automatic frame': ['pub', `https://media.qa.alummahnow.net/pub/${ID}/${CLEAR}/thumb.jpg`],
		'a private frame': ['priv', `https://media.qa.alummahnow.net/priv/-/${ID}/${CLEAR}/thumb.jpg`],
		'a frame that was moved to the private folder': ['pub', `https://media.qa.alummahnow.net/priv/-/${ID}/${CLEAR}/thumb.jpg`],
		"Bunny's": ['pub', `https://${BUNNY}/${GUID}/thumbnail.jpg`],
		"Bunny's, under our own id": ['pub', `https://${BUNNY}/${ID}/thumbnail.jpg`],
	} as const;
	for (const [name, [access, thumbnailUrl]] of Object.entries(covers)) it(`${name} is never the clear one, in a list, the cases and a case`, async () => {
		const s = await setup();
		forgetNoVideo();
		clearOwnerCache();
		s.env.bunny_hostname = BUNNY;
		const womenBlur = { of: CLEAR, result: 'women', blurred: { rev: BLURRED, access } };
		await s.video(ID, 'done', { rev: BLURRED, places: 'p', checked_at: 5, thumbnailUrl });
		const record = JSON.parse(await (await s.env.videos.get(ID)).text());
		const video = { ...record, womenBlur, thumbnailUrl, playUrl: `https://media.qa.alummahnow.net/pub/${ID}/${CLEAR}/master.m3u8`, videoUrl: `https://media.qa.alummahnow.net/pub/${ID}/${CLEAR}/video.mp4`, title: `see https://media.qa.alummahnow.net/pub/${ID}/${CLEAR}/stream.mp4`, media: { providers: { bunny: { ref: GUID, status: 'ready' } } }, r2: { ...record.r2, rev: CLEAR, access } };
		await s.env.videos.put(ID, JSON.stringify(video));
		s.run('UPDATE search_videos SET payload = ? WHERE id = ?', JSON.stringify(projectVideo(videoFixture(video))!.payload), ID);
		s.run("INSERT INTO media_provider_refs (provider, ref, video_id, created_at) VALUES ('bunny', ?, ?, 'x')", GUID, ID);
		const get = async (path: string) => { const res = await createBlurCorrectionsInternalRouter().request(path, undefined, s.env); return [res.status, await res.text()] as const; };
		await askAsOwner(s.env, ID, 'u2', () => requestCorrection(s.env, { kind: 'video', subject: ID, userId: 'u2', want: 'show' }, NOW));
		const id = await caseFor(s.env, 'video', ID, NOW);
		const files = await get('/files?list=blurred');
		const answers = [files, await get('/?status=open'), await get(`/${id}`)];
		for (const [status, text] of answers) {
			assert.equal(status, 200);
			assert.ok(!text.includes(CLEAR), text);
			const hosts = [...text.matchAll(/https?:\/\/[^"\s]+/g)].map(([address]) => new URL(address).host);
			assert.ok(hosts.length > 0 && hosts.every((host) => host !== BUNNY), text);
			const { result } = JSON.parse(text);
			const { image } = result.items?.[0] ?? result;
			assert.match(image, access === 'pub' ? new RegExp(`/pub/${ID}/${BLURRED}/thumb\\.jpg$`) : new RegExp(`/priv/(?!-/)[^/]+/${ID}/${BLURRED}/thumb\\.jpg$`), 'the blurred one, with a token where it is private');
		}
		const { preview } = JSON.parse(answers[2]![1]).result;
		const plays = access === 'pub' ? new RegExp(`/pub/${ID}/${BLURRED}/master\\.m3u8$`) : new RegExp(`/priv/(?!-/)[^/]+/${ID}/${BLURRED}/master\\.m3u8$`);
		assert.match(preview.playUrl, plays, 'what everybody sees, for who has no other way to ask for it');
		assert.deepEqual([preview.sources.map((x: { src: string }) => x.src), preview.videoUrl], [[preview.playUrl], null]);
		for (const hidden of [{ visibility: 'private', isPublic: false }, { review: { status: 'in_review' } }, { review: { status: 'checking' } }, { uploadStatus: 'processing' }, { suspensionHolds: [{ id: 'h' }] }]) {
			await s.env.videos.put(ID, JSON.stringify({ ...video, ...hidden }));
			const [status, text] = await get(`/${id}`);
			assert.deepEqual([status, JSON.parse(text).result.preview], [200, null], 'one that is not public plays only after a look that is written down');
		}
	});
	it('one that nobody is blurred in plays as it is, and a case opens also when nothing plays', async () => {
		const s = await setup();
		await s.video('v1', 'done', { checked_at: 5 });
		const id = await caseFor(s.env, 'video', 'v1', NOW).catch(async () => { await askAsOwner(s.env, 'v1', 'u2', () => requestCorrection(s.env, { kind: 'video', subject: 'v1', userId: 'u2', want: 'blur' }, NOW)); return s.env.SEARCH_DB.db.prepare('SELECT id FROM blur_cases').get().id; });
		const get = async () => { const res = await createBlurCorrectionsInternalRouter().request(`/${id}`, undefined, s.env); return [res.status, ((await res.json()) as any).result] as const; };
		const [status, result] = await get();
		assert.deepEqual([status, result.subject, result.preview], [200, 'v1', null]);
		const playUrl = 'https://media.qa.alummahnow.net/pub/v1/aaaaaaaa11111111/master.m3u8';
		await s.env.videos.put('v1', JSON.stringify({ ...JSON.parse(await (await s.env.videos.get('v1')).text()), playUrl }));
		const read = s.env.videos.get.bind(s.env.videos);
		let reads = 0;
		s.env.videos.get = (...args: [string]) => { reads++; return read(...args); };
		assert.equal((await get())[1].preview.playUrl, playUrl);
		const last = reads;
		reads = 0;
		s.env.videos.get = (...args: [string]) => { if (++reads === last) throw new Error('R2 away'); return read(...args); };
		const [also, without] = await get();
		assert.deepEqual([also, without.subject, without.preview], [200, 'v1', null], 'the preview alone failed');
		s.env.videos.get = read;
		s.picture('/n.jpg', 'none');
		const picture = await caseFor(s.env, 'picture', '/n.jpg', NOW);
		const answer = (await (await createBlurCorrectionsInternalRouter().request(`/${picture}`, undefined, s.env)).json()) as any;
		assert.ok(!('preview' in answer.result));
	});
	it('a case tells another file and another encode apart, and a report from both, without naming any', async () => {
		const s = await setup();
		await s.video('v1', 'done', { checked_at: 5 });
		const ask = (userId: string) => askAsOwner(s.env, 'v1', userId, () => requestCorrection(s.env, { kind: 'video', subject: 'v1', userId, want: 'blur' }, NOW));
		await ask('u2');
		const id = s.env.SEARCH_DB.db.prepare('SELECT id FROM blur_cases').get().id as string;
		const read = async () => readCorrection(s.env, id, NOW);
		const put = async (change: (v: any) => void) => { const v = JSON.parse(await (await s.env.videos.get('v1')).text()); change(v); await s.env.videos.put('v1', JSON.stringify(v)); };
		const first = await read();
		await ask('u3');
		const reported = await read();
		assert.ok(reported.version > first.version);
		assert.deepEqual([reported.file, reported.encode], [first.file, first.encode]);
		await put((v) => { v.r2.rev = 'dddddddd44444444'; });
		const encoded = await read();
		assert.equal(encoded.file, first.file);
		assert.notEqual(encoded.encode, first.encode);
		await put((v) => { v.r2.round = 'another'; v.uploadRound = 'another'; v.blurFile = 7; });
		const other = await read();
		assert.notEqual(other.file, first.file);
		for (const one of [first, encoded, other]) assert.ok(!/aaaaaaaa11111111|dddddddd44444444/.test(JSON.stringify(one)));
	});
});

describe('the numbers above them', () => {
	it('are of this month, with the money the media Worker keeps', async () => {
		const s = await setup();
		await s.video('now', 'done', { checked_at: NOW, seconds: 7200 });
		await s.video('before', 'done', { checked_at: Date.parse('2026-12-31T12:00:00Z'), seconds: 7200 });
		const { hoursThisMonth, budget } = await blurOverview(s.env, NOW);
		assert.deepEqual([hoursThisMonth, budget], [2, BUDGET]);
		assert.deepEqual(s.asked, [{ url: 'https://media.internal/internal/blur-budget', key: 'k' }]);
	});
	it('come without the money when it does not answer', async () => {
		for (const worker of [undefined, { fetch: async () => Response.json({ success: false }, { status: 500 }) }, { fetch: async () => { throw new Error('away'); } }]) {
			const s = await setup();
			s.env.MEDIA_WORKER = worker;
			assert.equal((await blurOverview(s.env, NOW)).budget, null);
		}
	});
});

describe('try again', () => {
	it('puts what was given up in line again, before all others', async () => {
		const s = await setup();
		await s.video('v1', 'failed', { error: 'x', tries: 2 });
		s.picture('/f.jpg', 'failed');
		assert.equal(await tryAgain(s.env, 'video', 'v1', NOW), 'waiting');
		assert.equal(await tryAgain(s.env, 'picture', '/f.jpg', NOW), 'waiting');
		assert.deepEqual([await s.ids('failed'), await s.ids('waiting')], [[], ['v1', '/f.jpg']]);
		assert.equal(await tryAgain(s.env, 'video', 'v1', NOW), 'nothing', 'it waits already');
		assert.equal(await tryAgain(s.env, 'picture', '/f.jpg', NOW), 'nothing');
	});
	it('only the one that was asked for', async () => {
		const s = await setup();
		for (const id of ['v1', 'v2']) await s.video(id, 'failed', { error: 'x' });
		for (const path of ['/a.jpg', '/b.jpg']) s.picture(path, 'failed');
		await tryAgain(s.env, 'video', 'v1', NOW);
		await tryAgain(s.env, 'picture', '/a.jpg', NOW);
		assert.deepEqual((await s.ids('failed')).sort(), ['/b.jpg', 'v2']);
	});
	it('a video over the length the limit allows stays too long, until the limit allows it', async () => {
		const most = longestToCheck(BUDGET.videoSeconds);
		assert.equal(most, 2200);
		const s = await setup();
		await s.video('over', 'long', { seconds: most + 1 });
		await s.video('fits', 'long', { seconds: most });
		assert.equal(await tryAgain(s.env, 'video', 'over', NOW), 'long');
		assert.deepEqual(await s.ids('failed'), ['over', 'fits'].sort());
		assert.equal(await tryAgain(s.env, 'video', 'fits', NOW), 'waiting');
		assert.deepEqual(await s.ids('failed'), ['over']);
	});
	it('"waiting" is said only of one that is then in line, also while a new encode runs', async () => {
		const s = await setup();
		const states: [string, Record<string, unknown>][] = [['waiting', {}], ['failed', { error: 'x' }], ['long', { seconds: 60 }], ['long', { seconds: 90_000 }], ['done', { checked_at: 5, rev: 'r', places: 'p' }]];
		for (const [job, status, visible] of [['', 'ready', 1], ['', 'transcoding', 1], ['older', 'ready', 1], ['older', 'transcoding', 1], ['', 'ready', 0]] as const) for (const [i, [state, more]] of states.entries()) {
			const id = `${state}${i}-${job || 'same'}-${status}-${visible}`;
			await s.video(id, state, { ...more, ...(job ? { encode_job: job } : {}) });
			s.run('UPDATE media_jobs SET status = ? WHERE video_id = ?', status, id);
			s.run('UPDATE search_videos SET visible = ? WHERE id = ?', visible, id);
			const before = await s.ids('failed');
			const now = await tryAgain(s.env, 'video', id, NOW);
			if (now === 'waiting') assert.ok((await s.ids('waiting')).includes(id), id);
			if (now === 'long') assert.ok((await s.ids('failed')).includes(id), id);
			if (now === 'nothing') assert.ok(!before.includes(id), `${id} was in the list of those that are tried again`);
		}
		await s.video('out', 'long', { seconds: 60, error: 'its check ran out of its time', again_job: 'e-out' });
		assert.equal(await tryAgain(s.env, 'video', 'out', NOW), 'long', 'it ran out of its time a second time');
	});
	it('the length is reckoned as the check reckons it', () => {
		assert.deepEqual([CHECK_START_SECONDS, CHECK_LEAST_A_SECOND], [START_SECONDS, LEAST_A_SECOND]);
		assert.equal(longestToCheck(CHECK_START_SECONDS - 1), 0);
	});
	it('not of one that is gone or under a takedown', async () => {
		const s = await setup();
		await s.video('held', 'failed');
		s.takedown('video', 'held');
		for (const id of ['held', 'nothing']) await assert.rejects(tryAgain(s.env, 'video', id, NOW), (e: { code?: string }) => e.code === 'not_found', id);
		assert.equal((s.env.SEARCH_DB.db.prepare("SELECT state FROM video_blur WHERE video_id = 'held'").get() as any).state, 'failed');
	});
});

describe('the routes', () => {
	it('nothing of it while the switch is off', async () => {
		const s = await setup(false);
		await s.video('v1', 'failed');
		await assert.rejects(listFiles(s.env, 'failed', FIRST, NOW), off);
		await assert.rejects(blurOverview(s.env, NOW), off);
		await assert.rejects(tryAgain(s.env, 'video', 'v1', NOW), off);
		assert.deepEqual(s.asked, []);
		assert.equal((await createBlurCorrectionsInternalRouter().request('/overview', undefined, s.env)).status, 404);
	});
	it('a look gives the address of the clear picture, also where its file is still public', async () => {
		const s = await setup();
		s.picture('/women.jpg', 'women');
		s.picture('/none.jpg', 'none');
		const look = async (path: string) => ((await (await createBlurCorrectionsInternalRouter().request(`/${await caseFor(s.env, 'picture', path, NOW)}/look`, { method: 'POST', body: JSON.stringify({ actorId: 'mod' }), headers: { 'content-type': 'application/json' } }, s.env)).json()) as any).result;
		assert.match((await look('/women.jpg')).url, /^https:\/\/media\.qa\.alummahnow\.net\/(?!pub\/)/);
		assert.match((await look('/none.jpg')).url, /\/none\.jpg$/);
	});
	it('the lists, the numbers, and a case with its name and the place a viewer named', async () => {
		const s = await setup();
		await s.video('v1', 'failed');
		const get = async (path: string) => { const res = await createBlurCorrectionsInternalRouter().request(path, undefined, s.env); return { status: res.status, result: ((await res.json()) as any).result }; };
		assert.equal((await get('/overview')).result.counts.failed, 1);
		assert.equal((await get('/files?list=failed')).result.items[0].title, 'T v1');
		const files = (await get('/files?list=failed')).result;
		assert.deepEqual([files.total, files.cursor, files.withheld], [1, null, false]);
		await s.video('v2', 'failed', { updated_at: 0 });
		const top = (await get('/files?list=failed&limit=1')).result;
		assert.deepEqual([top.cursor, (await get(`/files?list=failed&limit=1&cursor=${top.cursor}`)).result.items[0].subject], ['0~1~v1', 'v2']);
		for (const bad of ['/files', '/files?list=open', '/files?list=failed&cursor=1', "/files?list=failed&cursor=0~1~'", '/files?list=failed&limit=101', '/files?list=failed&limit=x', '/?limit=0']) assert.equal((await get(bad)).status, 400, bad);
		for (const [who, atMs] of [['u2', 185_000], ['u3', 60_000]] as const) await askAsOwner(s.env, 'v1', who, () => requestCorrection(s.env, { kind: 'video', subject: 'v1', userId: who, want: 'blur', atMs }, NOW));
		s.picture('/f.jpg', 'none');
		await requestCorrection(s.env, { kind: 'picture', subject: '/f.jpg', userId: 'u1', want: 'blur' }, NOW + 1);
		const first = (await get('/?status=open&limit=1')).result;
		assert.deepEqual([first.items.length, (await get(`/?status=open&limit=1&cursor=${first.cursor}`)).result.items[0].subject], [1, '/f.jpg']);
		const [one] = first.items;
		assert.deepEqual([one.title, one.blur, one.blurAtMs], ['T v1', 2, 60_000]);
		assert.equal((await get(`/${one.id}`)).result.title, 'T v1');
		const again = (body: object) => createBlurCorrectionsInternalRouter().request('/again', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }, s.env);
		assert.equal((await again({ kind: 'video', subject: 'v1' })).status, 400, 'who acts is missing');
		assert.deepEqual(((await (await again({ kind: 'video', subject: 'v1', actorId: 'mod' })).json()) as any).result, { now: 'waiting' });
	});
});
