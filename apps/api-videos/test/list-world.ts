/**
 * A catalogue as production's slow requests found it (2027-01-01): Shorts and videos of five channels by two people,
 * in R2 and in both indexes, with the Worker's own wiring of writes. `get` counts what a request waits for, `time` how long.
 */
import { createHash } from 'node:crypto';
import { forgetFeatureSwitches, ownershipCompleteKey, readSwitchRows, recordDiscoveryWriter, syncOwnership, syncSearchDocument, withDiscoveryVisibilityWrites } from '@al-ummah/shared-types';
import { DiscoveryHome } from '../src/endpoints/discovery/home';
import { PlaylistFetch } from '../src/endpoints/playlist/playlistFetch';
import { ShortsPublicFeed } from '../src/endpoints/video/publicPlay';
import { VideosList } from '../src/endpoints/video/videoList';
import { forgetBlurWomen } from '../src/lib/blur-women';
import { clearHealthCache } from '../src/lib/media/health';
import { clearMediaSettingsCache } from '../src/lib/media/settings';
import { buildAndStoreHomeSnapshot, resetHomeCacheForTests } from '../src/lib/ranking/homeCache';
import { withSearchSync } from '../src/lib/search/sync';
import { viewerBlockFilter } from '../src/lib/viewer-block-filter';
import { videoListInvalidation } from '../src/lib/videoListCache';
import { MemoryBucket, MemoryQueue, buildApp, videoFixture } from './helpers';
import { RoundTrips } from './round-trips';
import { SqliteD1 } from './search-sqlite-d1';

const START = Date.parse('2026-12-01T00:00:00.000Z');
const HOST = 'https://videos.api.test';
export const CHANNELS = ['c1', 'c2', 'c3', 'c4', 'c5'];
const VISIBILITY = 'discovery/visibility/v1/';

export type Json = Record<string, any>;

/** The Cache API in memory, with the lifetime each entry was given. Answers at once: it is the location's own. */
export class ColoCache {
	entries = new Map<string, { body: string; headers: [string, string][]; until: number }>();
	async match(url: string) {
		const entry = this.entries.get(String(url));
		return entry && entry.until > Date.now() ? new Response(entry.body, { headers: entry.headers }) : undefined;
	}
	async put(url: string, response: Response) {
		const age = Number(/max-age=(\d+)/.exec(response.headers.get('Cache-Control') ?? '')?.[1] ?? 0);
		this.entries.set(String(url), { body: await response.text(), headers: [...response.headers], until: Date.now() + age * 1000 });
	}
	async delete(url: string) {
		return this.entries.delete(String(url));
	}
}

/** ms of the `n`th call, and how many run at once (a Worker has six connections) */
export interface Delays {
	of(kind: 'r2' | 'd1', n: number): number;
	connections: number;
}

/** The env with each D1 and R2 call taking its time. */
function slowEnv(env: Json, delays: Delays): Json {
	let free = delays.connections;
	let n = 0;
	const queue: (() => void)[] = [];
	const wait = async <T>(kind: 'r2' | 'd1', call: () => Promise<T>): Promise<T> => {
		if (free > 0) free--;
		else await new Promise<void>((go) => queue.push(go));
		await new Promise((done) => setTimeout(done, delays.of(kind, ++n)));
		try {
			return await call();
		} finally {
			const next = queue.shift();
			if (next) next();
			else free++;
		}
	};
	const statement = (native: any): any => ({
		native,
		bind: (...values: unknown[]) => statement(native.bind(...values)),
		...Object.fromEntries(['first', 'all', 'run'].map((name) => [name, () => wait('d1', () => native[name]())])),
	});
	const slow = (binding: any) => {
		if (typeof binding?.prepare === 'function') return { prepare: (sql: string) => statement(binding.prepare(sql)), batch: (all: any[]) => wait('d1', () => binding.batch(all.map((s) => s.native))) };
		if (typeof binding?.get !== 'function') return binding;
		return new Proxy(binding, { get: (target, prop) => {
			const value = Reflect.get(target, prop, target);
			if (typeof value !== 'function') return value;
			return ['get', 'head', 'list', 'put', 'delete'].includes(prop as string) ? (...args: unknown[]) => wait('r2', () => value.apply(target, args)) : value.bind(target);
		} });
	};
	return Object.fromEntries(Object.entries(env).map(([name, binding]) => [name, slow(binding)]));
}

const ownerOf = (channelId: string) => (Number(channelId.slice(1)) % 2 ? 'anna' : 'bilal');

/** `s00` is the newest Short, `v00` the newest video. */
export function record(id: string, extra: Json = {}): Json {
	const n = Number(id.slice(1));
	const isShort = id.startsWith('s');
	const channelId = extra.channelId ?? CHANNELS[n % CHANNELS.length];
	return videoFixture({
		id,
		title: `Title ${id}`,
		titleLocalized: { en: `Title ${id}`, ar: `عنوان ${id}` },
		channelId,
		userId: ownerOf(channelId),
		uploadStatus: 'ready',
		dateCreated: new Date(START - n * 60_000 - (isShort ? 0 : 30_000)).toISOString(),
		duration: isShort ? 42 : 900,
		width: isShort ? 1080 : 1920,
		height: isShort ? 1920 : 1080,
		views: 100 + n,
		category: 'talks',
		thumbnailUrl: `https://img.test/${id}.jpg`,
		originalFilename: `private-name-${id}.mov`,
		likes: [{ userId: 'fan', dateCreated: '2026-12-01T00:00:00.000Z' }],
		comments: [{ id: 'k1', text: 'words of a viewer', userId: 'fan' }, { id: 'k2', text: 'gone', userId: 'fan', isDeleted: true }],
		r2: { status: 'ready', jobId: 'j', rev: 'abcdefgh12345678', access: 'pub', attempts: 1, queuedAt: 'x' },
		...extra,
	});
}

/** What a new isolate starts without. */
export function newIsolate(): void {
	clearMediaSettingsCache();
	clearHealthCache();
	resetHomeCacheForTests();
	forgetFeatureSwitches();
	forgetBlurWomen();
}

export async function listWorld(options: { shorts?: number; videos?: number; change?: Record<string, Json>; rails?: boolean | number; playlists?: Record<string, Json> } = {}) {
	const ids = [
		...Array.from({ length: options.shorts ?? 40 }, (_, i) => `s${String(i).padStart(2, '0')}`),
		...Array.from({ length: options.videos ?? 40 }, (_, i) => `v${String(i).padStart(2, '0')}`),
	];
	const records = Object.fromEntries(ids.map((id) => [id, record(id, options.change?.[id])]));
	const db = new SqliteD1();
	const videos = new MemoryBucket(records);
	const channelRecords = Object.fromEntries(CHANNELS.map((id) => [id, { id, name: `Channel ${id}`, nameLocalized: { en: `Channel ${id}`, ar: `قناة ${id}` }, userId: ownerOf(id), members: [], avatarUrl: `https://img.test/${id}.jpg`, dateCreated: '2026-01-01T00:00:00.000Z', dateModified: '2026-01-01T00:00:00.000Z' }]));
	const channels = new MemoryBucket(channelRecords);
	const playlists = new MemoryBucket(options.playlists ?? {});
	for (const id of CHANNELS) {
		const version = channels.uploaded.get(id)!.getTime();
		await syncSearchDocument(db as never, 'channel', id, channelRecords[id], { version });
		await syncOwnership(db as never, 'channel', id, channelRecords[id], Date.now(), version);
	}
	for (const id of [...ids].reverse()) {
		const version = videos.uploaded.get(id)!.getTime();
		await syncSearchDocument(db as never, 'video', id, JSON.parse(JSON.stringify(records[id])), { version });
		await syncOwnership(db as never, 'video', id, JSON.parse(JSON.stringify(records[id])), Date.now(), version);
	}
	for (const kind of ['video', 'channel', 'playlist', 'stream']) db.db.prepare('INSERT OR REPLACE INTO search_meta (key, value, updated_at) VALUES (?, ?, ?)').run(ownershipCompleteKey(kind as never), '1', 1);
	const settings = new MemoryBucket();
	for (const writer of ['admin-api', 'api-videos'] as const) {
		await recordDiscoveryWriter(settings as never, writer);
		settings.uploaded.set(`${VISIBILITY}ready/${writer}`, new Date(Date.now() - 120_001));
	}
	const stores: Json = {
		SEARCH_DB: db,
		MEDIA_PUBLIC_HOST: 'media.test',
		videos,
		channels,
		playlists,
		profiles: new MemoryBucket({ anna: { id: 'anna', email: 'a@example.test' }, bilal: { id: 'bilal', email: 'b@example.test' } }),
		global_settings: settings,
		queue: new MemoryQueue(),
	};
	const pending: Promise<unknown>[] = [];
	const barrier = withDiscoveryVisibilityWrites(stores) as Json;
	/** The Worker's own wiring: each write marks a withdrawal, then follows into both indexes */
	const env = withSearchSync(barrier as never, { waitUntil: (p: Promise<unknown>) => void pending.push(p) } as never) as unknown as Json;

	if (options.rails) {
		const now = Date.now();
		const rail = db.db.prepare("INSERT INTO discovery_rails (rail, scope, mode, label, items, signal_items, hash, computed_at) VALUES (?, ?, ?, ?, ?, ?, 'h', ?)");
		const item = db.db.prepare('INSERT INTO discovery_rail_items (rail, scope, position, video_id, reason, score) VALUES (?, ?, ?, ?, ?, ?)');
		for (const [n, name] of ['featured', 'trending:week', 'new', 'popular'].entries()) {
			const size = options.rails === true ? 10 : options.rails;
			rail.run(name, '', 'ranked', ['featured', 'trending', 'new_this_week', 'popular'][n], size, size, now);
			for (let i = 0; i < size; i++) item.run(name, '', i + 1, `v${String(n * size + i).padStart(2, '0')}`, 'ranked', 1);
		}
		await buildAndStoreHomeSnapshot(env as never);
	}

	const apps = new Map<string, ReturnType<typeof buildApp>>();
	const appFor = (userId?: string) => {
		const known = apps.get(userId ?? '');
		if (known) return known;
		const made = buildApp((r: any) => {
			r.use('*', videoListInvalidation);
			r.use('/api/*', viewerBlockFilter);
			r.get('/api/shorts', ShortsPublicFeed);
			r.get('/api/videos', VideosList);
			r.get('/api/discovery/home', DiscoveryHome);
			r.get('/api/playlists/:id', PlaylistFetch);
		}, userId ? { userId } : null);
		apps.set(userId ?? '', made);
		return made;
	};
	const context = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {}, props: {} };
	const settle = async () => {
		while (pending.length) await pending.shift();
	};
	const ask = async (on: Json, path: string, as?: string): Promise<Json> => {
		const res = await appFor(as).request(`${HOST}${path}`, {}, on as never, context as never);
		if (res.status !== 200) throw new Error(`${path}: ${res.status} ${await res.text()}`);
		return (await res.json()) as Json;
	};
	return {
		db, env, videos, channels, playlists, settings, settle,
		/** The videos bucket as a writer whose index write was lost: the rows still say what they said */
		lostIndex: barrier.videos as MemoryBucket,
		/** One request from a new isolate: its answer, and the calls of each round it waited for */
		async get(path: string, as?: string): Promise<{ body: Json; rounds: number; reads: string[]; steps: string[][] }> {
			newIsolate();
			const trips = new RoundTrips();
			const held = trips.env(env);
			// The Worker has read the feature switches before a route runs (src/index.ts); this app leaves that part out
			await trips.count(() => readSwitchRows(held));
			const { result, rounds, steps } = await trips.count(() => ask(held, path, as));
			await settle();
			return { body: result, rounds, reads: steps.flat(), steps };
		},
		/** How long the same request takes with `delays` */
		async time(path: string, delays: Delays, as?: string): Promise<number> {
			newIsolate();
			const slow = slowEnv(env, delays);
			const at = performance.now();
			await ask(slow, path, as);
			const took = performance.now() - at;
			await settle();
			return Math.round(took);
		},
		/** What an import does to the bucket meanwhile: `count` new videos, each created, then written again for each rendition before it is published */
		async importVideos(count: number, from = 0, renditions = 3) {
			for (let i = from; i < from + count; i++) {
				// Spread over the marks as real ids are, the same on every run
				const id = createHash('sha256').update(`import ${i}`).digest('hex').slice(0, 32);
				const body = (step: number) => JSON.stringify(record('v99', { id, uploadStatus: 'processing', isPublic: false, progress: step }));
				await env.videos.put(id, body(0), { onlyIf: { etagDoesNotMatch: '*' } });
				for (let step = 1; step <= renditions; step++) await env.videos.put(id, body(step), { onlyIf: { etagMatches: videos.etag(id) } });
			}
			await settle();
		},
		/** What a release does: new marks (scripts/release/promote.ts), then the new version's own, two minutes old */
		async release(version: string) {
			for (const writer of ['admin-api', 'api-videos'] as const) {
				await settings.put(`${VISIBILITY}target/${writer}`, JSON.stringify({ version }));
				await recordDiscoveryWriter(settings as never, writer, version);
				settings.uploaded.set(`${VISIBILITY}ready/${writer}`, new Date(Date.now() - 120_001));
			}
		},
		/** A write as the Worker makes it */
		async write(id: string, change: Json) {
			await env.videos.put(id, JSON.stringify({ ...videos.read(id), ...change }));
			await settle();
		},
	};
}
export type ListWorld = Awaited<ReturnType<typeof listWorld>>;

export function installColoCache(): ColoCache {
	const cache = new ColoCache();
	Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: cache } });
	return cache;
}

/** Half a minute or more later: the whole answers and the settings kept that long are over, what is kept longer is not. */
export function pagesExpire(cache: ColoCache): void {
	for (const [url, entry] of cache.entries) if (!url.includes('generation') && /max-age=([0-9]{1,2}|[12][0-9]{2})$/.test(new Map(entry.headers).get('cache-control') ?? '')) cache.entries.delete(url);
}
