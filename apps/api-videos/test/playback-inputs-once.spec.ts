/**
 * The provider settings and the provider health are two global_settings objects. A page that lists videos reads
 * each once per request, however many videos it has (Refs #864): with one read per video, a cold isolate paid 56 R2
 * reads for a playlist of 28 and 24 for a page of 12 Shorts, because every video asked before the first answer was kept.
 * The switch that blurs women (docs/features/blur-women.md) is a third read of every choice, from D1: the same rule.
 */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_MEDIA_SETTINGS, forgetFeatureSwitches, writeFeatureSwitch } from '@al-ummah/shared-types';
import { DownloadsSync } from '../src/endpoints/downloads/downloads';
import { PlaylistFetch } from '../src/endpoints/playlist/playlistFetch';
import { PlaylistQueue } from '../src/endpoints/playlist/playlistQueue';
import { ShortsPublicFeed } from '../src/endpoints/video/publicPlay';
import { VideoAudio } from '../src/endpoints/video/videoAudio';
import { forgetBlurWomen } from '../src/lib/blur-women';
import { clearHealthCache, HEALTH_KEY } from '../src/lib/media/health';
import { clearMediaSettingsCache, saveMediaSettings, SETTINGS_KEY } from '../src/lib/media/settings';
import { MemoryBucket, MemoryQueue, buildApp, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const COUNT = 12;
const IDS = Array.from({ length: COUNT }, (_, i) => `s${String(i).padStart(2, '0')}`);
const R2 = { status: 'ready', jobId: 'j', rev: 'abcdefgh12345678', access: 'pub', attempts: 1, queuedAt: 'x' };

/** global_settings that notes the keys read. */
class SettingsBucket extends MemoryBucket {
	reads: string[] = [];
	override async get(key: string) {
		this.reads.push(key);
		return super.get(key);
	}
	/** Reads of the two playback objects since the last call */
	take(): string[] {
		return this.reads.splice(0).filter((key) => key === SETTINGS_KEY || key === HEALTH_KEY).sort();
	}
}

const orderSettings = (order: string[]) => ({ ...DEFAULT_MEDIA_SETTINGS, playback: { ...DEFAULT_MEDIA_SETTINGS.playback, strategy: 'priority', order } });

function setup() {
	const db = new SqliteD1();
	const at = '2026-01-01T00:00:00.000Z';
	IDS.forEach((id, i) => db.db.prepare('INSERT INTO search_videos (rowid, id, channel_id, visible, is_live, is_short, created_at, payload) VALUES (?, ?, ?, 1, 0, 1, ?, \'{}\')').run(i + 1, id, 'ch', 1_800_000_000_000 - i));
	return {
		SEARCH_DB: db,
		MEDIA_PUBLIC_HOST: 'media.qa.alummahnow.net',
		bunny_hostname: 'vz-25839d05-80d.b-cdn.net',
		global_settings: new SettingsBucket({ [SETTINGS_KEY]: orderSettings(['r2', 'bunny']), [HEALTH_KEY]: { checkedAt: at, providers: {} } }),
		playlists: new MemoryBucket({ pl: { id: 'pl', userId: 'owner', channelId: 'ch', title: 'Series', videos: IDS, isPublic: true, dateCreated: at, dateModified: at } }),
		videos: new MemoryBucket(Object.fromEntries(IDS.map((id) => [id, videoFixture({
			id, title: id, userId: 'owner', channelId: 'ch', uploadStatus: 'ready', duration: 42, width: 1080, height: 1920, r2: R2, womenBlur: { of: R2.rev, result: 'none' },
			playUrl: `https://vz-25839d05-80d.b-cdn.net/${id}/playlist.m3u8`,
		})]))),
		channels: new MemoryBucket({ ch: { id: 'ch', name: 'Channel', userId: 'owner', members: [], dateCreated: at, dateModified: at } }),
		profiles: new MemoryBucket(),
		queue: new MemoryQueue(),
	};
}

const PAGES: { name: string; path: string; sources(body: any): (string | undefined)[] }[] = [
	{ name: 'GET /api/playlists/:id?includeVideos=true', path: '/api/playlists/pl?includeVideos=true', sources: (body) => body.videoItems.map((v: any) => v.delivery?.source) },
	{ name: 'GET /api/playlists/:id/queue', path: `/api/playlists/pl/queue?limit=${COUNT}`, sources: (body) => body.result.items.map((v: any) => v.delivery?.source) },
	{ name: 'GET /api/shorts', path: `/api/shorts?limit=${COUNT}`, sources: (body) => body.items.map((v: any) => (v.hls.includes('media.qa') ? 'r2' : 'bunny')) },
];

async function get(env: unknown, path: string) {
	const res = await buildApp((r: any) => {
		r.get('/api/playlists/:id', PlaylistFetch);
		r.get('/api/playlists/:id/queue', PlaylistQueue);
		r.get('/api/shorts', ShortsPublicFeed);
	}, null).request(path, {}, env as never);
	assert.equal(res.status, 200);
	return res.json();
}

/** What a new isolate, or 30 s, does to the kept copies */
const forget = () => {
	clearMediaSettingsCache();
	clearHealthCache();
	forgetFeatureSwitches();
	forgetBlurWomen();
};

beforeEach(forget);

describe('the playback settings and health are read once per request', () => {
	for (const page of PAGES) {
		it(page.name, async () => {
			const env = setup();
			const first = page.sources(await get(env, page.path));
			assert.deepEqual(first, IDS.map(() => 'r2'), 'every video follows the stored settings');
			assert.deepEqual(env.global_settings.take(), [SETTINGS_KEY, HEALTH_KEY].sort(), 'one read of each object, whatever the number of videos');

			// Within the isolate's 30 s: none, as before
			await get(env, page.path);
			assert.deepEqual(env.global_settings.take(), []);

			// A save here applies to the next request at once
			await saveMediaSettings(env as never, orderSettings(['bunny', 'r2']), 'admin-1');
			assert.deepEqual(page.sources(await get(env, page.path)), IDS.map(() => 'bunny'));

			// A save elsewhere applies as soon as the kept copy ends
			env.global_settings.store.set(SETTINGS_KEY, JSON.stringify(orderSettings(['r2', 'bunny'])));
			forget();
			assert.deepEqual(page.sources(await get(env, page.path)), IDS.map(() => 'r2'));
		});
	}
});

/** The requests that ask whether women are blurred, with the switch's reads in D1 counted. */
const SWITCH_READERS: { name: string; path: string; body?: unknown }[] = [
	...PAGES.map(({ name, path }) => ({ name, path })),
	{ name: 'POST /api/downloads/sync', path: '/api/downloads/sync', body: { videoIds: IDS } },
	{ name: 'GET /api/videos/:id/audio', path: `/api/videos/${IDS[0]}/audio` },
];

async function ask(env: unknown, { path, body }: { path: string; body?: unknown }) {
	const app = buildApp((r: any) => {
		r.get('/api/playlists/:id', PlaylistFetch);
		r.get('/api/playlists/:id/queue', PlaylistQueue);
		r.get('/api/shorts', ShortsPublicFeed);
		r.post('/api/downloads/sync', DownloadsSync);
		r.get('/api/videos/:id/audio', VideoAudio);
	}, { userId: 'usr_viewer' });
	const init = body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {};
	const res = await app.request(path, init, env as never);
	assert.equal(res.status, 200, path);
}

/** The D1 of `env`, with every read of the switches counted, and failing when told to */
function watched(env: { SEARCH_DB: SqliteD1 }) {
	const seen = { reads: 0, away: false };
	const db = env.SEARCH_DB;
	const SEARCH_DB = new Proxy(db, {
		get(target, key) {
			if (key !== 'prepare') return Reflect.get(target, key, target);
			return (sql: string) => {
				if (/FROM feature_switches/.test(sql)) {
					seen.reads++;
					if (seen.away) throw new Error('D1 is away');
				}
				return target.prepare(sql);
			};
		},
	});
	return { env: { ...env, SEARCH_DB }, seen };
}

describe('the switch that blurs women is read once per request, off or on', () => {
	for (const reader of SWITCH_READERS) {
		for (const on of [false, true]) {
			it(`${reader.name}, ${on ? 'on' : 'off'}`, async () => {
				const { env, seen } = watched(setup());
				for (const key of ['offlineDownloads', ...(on ? ['blurWomen'] : [])] as const) {
					await writeFeatureSwitch(env as never, { key, enabled: true, expectedVersion: 0, actorId: 'admin-1', currentStored: false });
				}
				forget();
				seen.reads = 0;
				await ask(env, reader);
				assert.equal(seen.reads, 1);
				await ask(env, reader);
				assert.equal(seen.reads, 1, 'none within 30 s');
			});
		}
	}

	it('while the database is away, requests do not each ask it again', async () => {
		const { env, seen } = watched(setup());
		seen.away = true;
		await ask(env, SWITCH_READERS[1]!);
		const first = seen.reads;
		await ask(env, SWITCH_READERS[1]!);
		assert.equal(first, 1);
		assert.equal(seen.reads, 1);
	});
});
