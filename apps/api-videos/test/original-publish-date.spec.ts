/**
 * An imported video keeps the date it first came out (lib/published.ts): that is its publish date once
 * it is public, a channel's list follows it, subscribers are not told, and no public response has the
 * stored field. A date a person chose here (a schedule, a premiere) counts before it.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { applyOriginalDate, markPublished, originalPublishDate } from '../src/lib/published';
import { isAnnounceable } from '../src/lib/notification-events';
import { publicVideoFields } from '../src/lib/transformations';
import { applyPlan, planSync } from '../src/lib/processing/sync';
import { withSearchSync } from '../src/lib/search/sync';
import { runOwnershipPass } from '../src/lib/search/ownership';
import { VideoUpdate } from '../src/endpoints/video/videoUpdate';
import { ChannelVideosList } from '../src/endpoints/channel/channelVideosList';
import { MemoryBucket, MemoryQueue, buildApp, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const NOW = '2026-12-29T12:00:00.000Z';
const OLD = '2021-05-01T00:00:00.000Z';
const youtube = (publishedAt: string | null) => ({ platform: 'youtube', videoId: 'yt', publishedAt, madeForKids: false, importId: 'i' });
const PUBLIC = { isPublic: true, uploadStatus: 'ready' };

describe('originalPublishDate', () => {
	it('reads the stored date, else YouTube’s; another network’s import has none', () => {
		assert.equal(originalPublishDate({ originalPublishedAt: OLD, importedFrom: youtube('2019-01-01T00:00:00Z') }, NOW), OLD);
		assert.equal(originalPublishDate({ importedFrom: youtube('2019-01-01T00:00:00Z') }, NOW), '2019-01-01T00:00:00.000Z');
		assert.equal(originalPublishDate({ importedFrom: { platform: 'x', postedAt: OLD } }, NOW), null);
		assert.equal(originalPublishDate({}, NOW), null);
	});

	it('refuses an unreadable date, one before YouTube’s first day and one ahead', () => {
		for (const bad of ['soon', '2005-02-13T23:59:59Z', '2026-12-29T12:00:01Z']) assert.equal(originalPublishDate({ originalPublishedAt: bad }, NOW), null, bad);
		assert.equal(originalPublishDate({ originalPublishedAt: '2005-02-14T00:00:00Z' }, NOW), '2005-02-14T00:00:00.000Z');
	});
});

describe('the original date when a video becomes public', () => {
	it('is the publish date; the release of a schedule and a premiere keep their own', () => {
		const publish = (fields: Record<string, unknown>, chosen?: boolean) => {
			const after = { ...PUBLIC, ...fields } as Record<string, unknown>;
			markPublished({ ...after, isPublic: false }, after, NOW, chosen);
			return after.publishedAt;
		};
		assert.equal(publish({ originalPublishedAt: OLD }), OLD);
		assert.equal(publish({ importedFrom: youtube(OLD) }), OLD, 'moved from YouTube as private');
		assert.equal(publish({ importedFrom: youtube(null) }), NOW);
		assert.equal(publish({ originalPublishedAt: OLD, publishedViaSchedule: true }), NOW);
		assert.equal(publish({ originalPublishedAt: OLD }, true), NOW);
	});

	it('applies at once to a video that is or was public, and only waits on one that never was', () => {
		const apply = (fields: Record<string, unknown>) => {
			const video = { ...fields } as Record<string, unknown>;
			applyOriginalDate(video, OLD, false);
			assert.equal(video.originalPublishedAt, OLD);
			return video.publishedAt;
		};
		assert.equal(apply({ ...PUBLIC, publishedAt: NOW }), OLD);
		assert.equal(apply(PUBLIC), OLD, 'public from before publish dates were recorded');
		assert.equal(apply({ isPublic: false, publishedAt: NOW }), OLD, 'made private again');
		assert.equal(apply({ isPublic: false }), undefined);
		assert.equal(apply({ ...PUBLIC, publishedAt: NOW, publishedViaSchedule: true }), NOW);
	});

	it('processing that ends on a public video gives it the original date', () => {
		const video = { id: 'v', isPublic: true, uploadStatus: 'processing' as const, originalPublishedAt: OLD };
		applyPlan(video, planSync(video, { guid: 'v', status: 4, encodeProgress: 100, availableResolutions: '360p' } as never, { host: 'cdn.example', now: new Date(NOW) }));
		assert.equal((video as { publishedAt?: string }).publishedAt, OLD);
	});
});

describe('what others see of it', () => {
	it('subscribers are not told about it, unless a person scheduled it here', () => {
		const video = { id: 'v', channelId: 'c', ...PUBLIC };
		assert.equal(isAnnounceable(video), true);
		assert.equal(isAnnounceable({ ...video, originalPublishedAt: OLD }), false);
		assert.equal(isAnnounceable({ ...video, originalPublishedAt: OLD, publishedViaSchedule: true }), true);
	});

	it('the public view has publishedAt, not the stored field', () => {
		const view = publicVideoFields({ ...videoFixture({ id: 'v' }), publishedAt: OLD, originalPublishedAt: OLD });
		assert.equal((view as { publishedAt?: string }).publishedAt, OLD);
		assert.equal('originalPublishedAt' in view, false);
	});
});

describe('a channel’s videos', () => {
	it('come newest first by the original date, ties in a fixed order over pages, also one made public later', async () => {
		const db = new SqliteD1();
		// Imported in one go, so the import times say nothing of the order
		const imported = (id: string, original: string, extra: Record<string, unknown> = {}) => videoFixture({
			id, userId: 'owner', channelId: 'ch', duration: 600, ...PUBLIC, dateCreated: '2026-12-20T10:00:00.000Z', originalPublishedAt: original, publishedAt: original, ...extra,
		});
		const pending: Promise<unknown>[] = [];
		const env = withSearchSync({
			SEARCH_DB: db,
			videos: new MemoryBucket({
				a: imported('a', '2020-01-01T00:00:00.000Z'),
				b: imported('b', '2023-01-01T00:00:00.000Z'),
				t2: imported('t2', '2022-01-01T00:00:00.000Z'),
				t1: imported('t1', '2022-01-01T00:00:00.000Z'),
				later: imported('later', OLD, { isPublic: false, publishedAt: undefined }),
			}),
			channels: new MemoryBucket({ ch: { id: 'ch', name: 'Channel', userId: 'owner', dateCreated: '2026-01-01T00:00:00.000Z', subscribers: [] } }),
			playlists: new MemoryBucket(), community_posts: new MemoryBucket(), queue: new MemoryQueue(), MODERATION_QUEUE: new MemoryQueue(),
		}, { waitUntil: (p: Promise<unknown>) => { pending.push(p); } }) as never;
		for (const kind of ['channel', 'video'] as const) await runOwnershipPass(env, kind);
		const app = buildApp((r: any) => { r.get('/api/channels/:id/videos', ChannelVideosList); r.put('/api/videos/:id', VideoUpdate); }, { userId: 'owner' });
		const visitor = buildApp((r: any) => r.get('/api/channels/:id/videos', ChannelVideosList), null);
		const ids = async (query: string) => ((await (await visitor.request(`/api/channels/ch/videos?${query}`, {}, env)).json()) as any).data.map((v: any) => v.id);

		assert.deepEqual(await ids('limit=12'), ['b', 't2', 't1', 'a']);
		const page1 = (await (await visitor.request('/api/channels/ch/videos?limit=1', {}, env)).json()) as any;
		const page2 = (await (await visitor.request(`/api/channels/ch/videos?limit=1&cursor=${page1.cursor}`, {}, env)).json()) as any;
		assert.deepEqual([page1.data[0].id, page2.data[0].id, ...await ids(`limit=2&cursor=${page2.cursor}`)], ['b', 't2', 't1', 'a'], 'a page that ends between two equal dates');
		assert.deepEqual(await ids('limit=12&sort=oldest'), ['a', 't1', 't2', 'b']);

		const put = await app.request('/api/videos/later', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ isPublic: true }) }, env);
		assert.equal(put.status, 200);
		await Promise.all(pending);
		assert.deepEqual(await ids('limit=12'), ['b', 't2', 't1', 'later', 'a'], 'its index row follows the record');
	});
});
