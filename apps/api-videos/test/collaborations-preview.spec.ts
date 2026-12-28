/**
 * Who can open what of a video a channel is invited to or credited on (AUN-958, R6, R20), through the mounted
 * app: the preview and its captions follow the invitation, every other route follows the video alone. One test
 * for each kind of video in each state; within it, one line for each route.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { code, setup, useCollaborationsApp } from './collaborations-app';
import { MemoryBucket } from './helpers';
import { mayFetch } from '../src/lib/live/access';
import { clearMediaSettingsCache, saveMediaSettings } from '../src/lib/media/settings';
import { DEFAULT_MEDIA_SETTINGS } from '@al-ummah/shared-types';

useCollaborationsApp();

const VTT = 'WEBVTT\n\n00:00.000 --> 00:01.000\nfixture caption\n';
const REV = 'abcdefgh12345678';
const LIVE_HOST = 'live.qa.example';
const MEDIA_HOST = 'media.qa.example';
const VIDEOS = {
	private: { isPublic: false },
	unlisted: { isPublic: false, isUnlisted: true },
	scheduled: { isPublic: false, scheduledPublishStatus: 'scheduled', scheduledPublishDate: '2099-01-01T00:00:00Z' },
} as const;
const STATES = ['waiting', 'accepted', 'declined', 'removed', 'withdrawn', 'expired'] as const;
type App = Awaited<ReturnType<typeof setup>>;

async function invited(video: Record<string, unknown> = VIDEOS.private, state: (typeof STATES)[number] = 'waiting') {
	const t = await setup();
	Object.assign(t.env, { MEDIA_SIGN_KEY: 'sign-key', MEDIA_PUBLIC_HOST: MEDIA_HOST, LIVE_PUBLIC_HOST: LIVE_HOST, LIVE_INGEST_SECRET: 'synthetic-secret', subtitles: new MemoryBucket(), playlists: new MemoryBucket(), community_posts: new MemoryBucket() });
	t.sql.db.prepare("INSERT INTO feature_switches (key, enabled, version, updated_by, updated_at) VALUES ('offlineDownloads', 1, 1, 'admin', 'now')").run();
	const subtitles = t.env.subtitles as MemoryBucket;
	await subtitles.put('v1/en.vtt', VTT);
	await subtitles.put('v1/metadata.json', JSON.stringify({ videoId: 'v1', tracks: [{ id: 't', language: 'en', label: 'English', kind: 'captions', origin: 'machine', isDefault: true, status: 'ready', url: 'https://cdn.example/v1/en.vtt' }] }));
	// Captions may be saved as a file by viewers, so that route too answers by the video alone
	await (t.env.global_settings as MemoryBucket).put('captions/settings.json', JSON.stringify({ viewerDownload: { enabled: true } }));
	clearMediaSettingsCache();
	await saveMediaSettings(t.env as never, { ...DEFAULT_MEDIA_SETTINGS, providers: { bunny: { enabled: true }, r2: { enabled: true } }, playback: { ...DEFAULT_MEDIA_SETTINGS.playback, order: ['r2', 'bunny'] } }, 'admin');
	await t.video('v1', { uploadStatus: 'ready', duration: 61, r2: { status: 'ready', jobId: 'j', rev: REV, access: 'priv', attempts: 1, queuedAt: 'x', result: { rungs: [{ name: '720p' }] } }, ...video });
	// The invited channel's own playlist holds the video, as when it was public once
	await (t.env.playlists as MemoryBucket).put('list', JSON.stringify({ id: 'list', name: 'Mine', userId: 'bee', channelId: 'b', isPublic: true, videos: ['v1'], dateCreated: '2026-01-01T00:00:00Z', dateModified: '2026-01-01T00:00:00Z' }));
	assert.equal((await t.save(['b'])).status, 200);
	const id = t.rows()[0].id as string;
	await enter(t, id, state);
	return { ...t, id };
}

async function enter(t: App, id: string, state: (typeof STATES)[number]) {
	const answer = async (what: string) => assert.equal((await t.call('bee', 'POST', `/api/collaborations/${id}/${what}`)).status, 200, what);
	if (state === 'accepted' || state === 'removed' || state === 'withdrawn') await answer('accept');
	if (state === 'declined') await answer('decline');
	if (state === 'withdrawn') await answer('withdraw');
	if (state === 'removed') assert.equal((await t.save([])).status, 200);
	if (state === 'expired') t.sql.db.prepare('UPDATE collaborations SET expires_at = 5 WHERE id = ?').run(id);
}

/** Every other way to the video: what the invited channel's owner gets, and whether the video is in the playlist. */
async function elsewhere(t: App, user: string | null) {
	const status = async (method: string, path: string, body?: unknown) => (await t.call(user, method, path, body)).status;
	const list = await t.call(user, 'GET', '/api/playlists/list?includeVideos=true');
	assert.equal(list.status, 200, list.text);
	return {
		page: await status('GET', '/api/videos/v1'),
		playback: await status('GET', '/api/videos/v1/playback?exclude=bunny'),
		audio: await status('GET', '/api/videos/v1/audio'),
		captions: [await status('GET', '/api/videos/v1/subtitles'), await status('GET', '/api/videos/v1/subtitles/en')],
		captionFile: await status('GET', '/api/videos/v1/subtitles/en/download'),
		chapters: await status('GET', '/api/videos/v1/chapters'),
		comments: await status('GET', '/api/videos/v1/comments'),
		publicPlay: await status('GET', '/api/videos/v1/play'),
		inPlaylist: JSON.stringify(list.body).includes('"v1"'),
	};
}

describe('who can open what, by the video and the state of the invitation', () => {
	for (const [kind, video] of Object.entries(VIDEOS)) {
		for (const state of STATES) {
			it(`${kind}, ${state}`, async () => {
				const t = await invited(video, state);
				const open = state === 'waiting' || state === 'accepted';
				for (const user of ['bee', 'bee-editor']) {
					const preview = await t.call(user, 'GET', `/api/collaborations/${t.id}/preview`);
					const captions = await t.call(user, 'GET', `/api/collaborations/${t.id}/preview/captions/en`);
					assert.deepEqual([preview.status, captions.status], open ? [200, 200] : [404, 404], `${user}: preview and its captions`);
					assert.deepEqual([preview.cache, captions.cache], ['private, no-store', 'private, no-store']);
				}
				const byLink = kind === 'unlisted';
				const seen = await elsewhere(t, 'bee');
				const { publicPlay, audio, ...rest } = seen;
				assert.deepEqual(rest, byLink
					? { page: 200, playback: 200, captions: [200, 200], captionFile: 200, chapters: 200, comments: 200, inPlaylist: false }
					: { page: 404, playback: 404, captions: [404, 404], captionFile: 404, chapters: 404, comments: 404, inPlaylist: false });
				if (!byLink) assert.deepEqual([publicPlay, audio], [404, 404]);
				// An invitation changes none of it: someone with no part in the video gets exactly the same
				assert.deepEqual(seen, await elsewhere(t, 'cee'));
				assert.equal((await t.call('bee', 'POST', '/api/videos/v1/downloads', {})).status, byLink ? 403 : 404, 'download');
				assert.equal((await t.call('bee', 'POST', '/api/videos/v1/comments', { text: 'salam' })).status === 404, !byLink, 'writing a comment');
				// The website's share card, embed, oEmbed and X card read the video signed out (apps/web/src/lib/embed/content.ts)
				assert.equal((await t.call(null, 'GET', '/api/videos/v1')).status, byLink ? 200 : 404, 'share card and embed');
				assert.equal((await t.call(null, 'GET', '/api/videos/v1/x-stream')).status, 404, 'X card stream: public videos only');
			});
		}
	}
});

describe('the preview', () => {
	it('names what plays, signed, with captions whose own address opens them', async () => {
		const t = await invited();
		const { status, body, text } = await t.call('bee-editor', 'GET', `/api/collaborations/${t.id}/preview`);
		assert.equal(status, 200, text);
		const { data } = body;
		assert.match(data.playUrl, new RegExp(`^https://${MEDIA_HOST}/priv/[^/]+/v1/${REV}/master\\.m3u8$`));
		assert.deepEqual([data.id, data.duration, data.delivery, data.sources.map((s: any) => s.src)], ['v1', 61, { source: 'r2' }, [data.playUrl]]);
		assert.deepEqual(data.captions, [{ language: 'en', label: 'English (auto-generated)', labelLocalized: data.captions[0].labelLocalized, isDefault: true, url: `/api/collaborations/${t.id}/preview/captions/en` }]);
		const track = await t.call('bee-editor', 'GET', data.captions[0].url);
		assert.deepEqual([track.status, track.text], [200, VTT]);
		assert.deepEqual(code(await t.call('bee', 'GET', `/api/collaborations/${t.id}/preview/captions/ar`)), [404, 'not_found']);
	});

	it('captions from before the metadata file are the ones on the video; an empty file means there are none', async () => {
		const t = await invited({ ...VIDEOS.private, subtitles: [{ id: 'old', language: 'en', label: 'English', kind: 'captions', isDefault: true, status: 'ready' }] });
		const languages = async () => (await t.call('bee', 'GET', `/api/collaborations/${t.id}/preview`)).body.data.captions.map((track: any) => track.language);
		const subtitles = t.env.subtitles as MemoryBucket;
		await subtitles.delete('v1/metadata.json');
		assert.deepEqual(await languages(), ['en']);
		assert.equal((await t.call('bee', 'GET', `/api/collaborations/${t.id}/preview/captions/en`)).text, VTT);
		await subtitles.put('v1/metadata.json', JSON.stringify({ videoId: 'v1', tracks: [] }));
		assert.deepEqual(await languages(), []);
	});

	it('storage that can’t be read is an error to try again, not a video that is gone', async () => {
		const t = await invited();
		const get = t.videos.get.bind(t.videos);
		t.videos.get = (async () => { throw new Error('R2 down'); }) as never;
		assert.ok((await t.call('bee', 'GET', `/api/collaborations/${t.id}/preview`)).status >= 500);
		t.videos.get = get as never;
		assert.equal((await t.call('bee', 'GET', `/api/collaborations/${t.id}/preview`)).status, 200);
	});

	it('nobody without a role on the invited channel, the video’s own team included; signed out is 401', async () => {
		const t = await invited();
		for (const path of [`/api/collaborations/${t.id}/preview`, `/api/collaborations/${t.id}/preview/captions/en`, '/api/collaborations/none/preview']) {
			for (const user of ['cee', 'owner', 'editor']) assert.deepEqual(code(await t.call(user, 'GET', path)), [404, 'not_found'], `${user} ${path}`);
			assert.equal((await t.call(null, 'GET', path)).status, 401);
		}
	});

	it('ends with the role, the invited channel or the video', async () => {
		const ends: Record<string, (t: App) => Promise<unknown>> = {
			'a role taken away': async (t) => t.channels.put('b', JSON.stringify({ ...JSON.parse(await (await t.channels.get('b'))!.text()), userId: 'someone', members: [] })),
			'the invited channel deleted': async (t) => t.channels.put('b', JSON.stringify({ ...JSON.parse(await (await t.channels.get('b'))!.text()), isDeleted: true })),
			'the video in the trash': (t) => t.video('v1', { isDeleted: true, isHidden: true }),
			'the video hidden by the team': (t) => t.video('v1', { isHidden: true }),
		};
		for (const [name, end] of Object.entries(ends)) {
			for (const state of ['waiting', 'accepted'] as const) {
				const t = await invited(VIDEOS.private, state);
				assert.equal((await t.call('bee', 'GET', `/api/collaborations/${t.id}/preview`)).status, 200);
				await end(t);
				for (const path of ['preview', 'preview/captions/en']) assert.deepEqual(code(await t.call('bee', 'GET', `/api/collaborations/${t.id}/${path}`)), [404, 'not_found'], `${name}, ${state}, ${path}`);
			}
		}
	});

	it('a video moved to another channel: the invitation ends, a credit stays with the video', async () => {
		for (const [state, status] of [['waiting', 404], ['accepted', 200]] as const) {
			const t = await invited(VIDEOS.private, state);
			await t.video('v1', { channelId: 'c' });
			assert.equal((await t.call('bee', 'GET', `/api/collaborations/${t.id}/preview`)).status, status, state);
		}
	});

	it('a video still processing answers without a playlist', async () => {
		const t = await invited({ ...VIDEOS.private, uploadStatus: 'processing', r2: undefined });
		const processing = await t.call('bee', 'GET', `/api/collaborations/${t.id}/preview`);
		assert.deepEqual([processing.status, processing.body.data.playUrl, processing.body.data.sources], [200, undefined, []]);
	});

	it('one held or rejected by review does not open, its captions neither, also when that came after accepting', async () => {
		for (const state of ['waiting', 'accepted'] as const) {
			const t = await invited(VIDEOS.private, state);
			for (const status of ['checking', 'in_review', 'rejected', 'appealed']) {
				await t.video('v1', { ...VIDEOS.private, uploadStatus: 'ready', review: { status, reviewId: 'r' } });
				for (const path of ['preview', 'preview/captions/en']) assert.deepEqual(code(await t.call('bee', 'GET', `/api/collaborations/${t.id}/${path}`)), [404, 'not_found'], `${state}, ${status}, ${path}`);
			}
		}
	});
});

describe('the preview of a live stream’s recording', () => {
	async function recording(extra: Record<string, unknown>) {
		const t = await invited();
		await t.videos.put('livestream:s1', JSON.stringify({ id: 's1', channelId: 'a', userId: 'owner', title: 'Lesson', status: 'ended', sessionId: 'sess', vodUrl: `https://${LIVE_HOST}/hls/sess/vod.m3u8`, ...extra }));
		t.sql.db.prepare("INSERT INTO collaborations (id, item_kind, item_id, owner_channel_id, channel_id, state, invited_by, invited_at, expires_at) VALUES ('rec', 'stream', 's1', 'a', 'b', 'waiting', 'owner', ?, ?)").run(Date.now(), Date.now() + 1e9);
		return { ...t, preview: await t.call('bee', 'GET', '/api/collaborations/rec/preview') };
	}

	it('an open one plays as it is, a private one with a signature the edge accepts, a hidden one not at all', async () => {
		const open = await recording({});
		assert.deepEqual([open.preview.status, open.preview.body.data], [200, { id: 's1', playUrl: `https://${LIVE_HOST}/hls/sess/vod.m3u8`, sources: [], captions: [] }]);
		const hidden = await recording({ isPrivate: true });
		const token = new RegExp(`^https://${LIVE_HOST}/hls/sess/([^/]+)/vod\\.m3u8$`).exec(hidden.preview.body.data.playUrl)?.[1];
		assert.equal(await mayFetch(hidden.env as never, 'sess', { access: 'managers', reviewIds: [] }, token!), true);
		assert.deepEqual(code((await recording({ isHidden: true })).preview), [404, 'not_found']);
		assert.deepEqual(code((await recording({ isDeleted: true })).preview), [404, 'not_found']);
	});
});
