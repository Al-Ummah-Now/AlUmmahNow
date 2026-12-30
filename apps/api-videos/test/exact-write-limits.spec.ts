/**
 * Comments (10 a minute) and posts with cards (5 a minute) are counted exactly, per signed-in person,
 * whatever the number of requests at the same moment (middleware/bot-protection.ts refuseOverLimit).
 */
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CreatePostComment } from '../src/endpoints/community/post-comment-create';
import { CreateCommunityPost } from '../src/endpoints/community/create-post';
import { PublishCard } from '../src/endpoints/community/cards';
import { CommentCreate } from '../src/endpoints/video/commentCreate';
import { takeFromWindow, withinLimit } from '../src/middleware/rate-limit';
import { clearPlatformLimitsCache } from '../src/lib/platform/limits';
import { EDGE_RATE_LIMITS_KEY } from '@al-ummah/shared-types';
import { MemoryBucket, MemoryQueue, buildApp, videoFixture } from './helpers';
import { RoundTrips } from './round-trips';
import { SqliteD1 } from './search-sqlite-d1';
import { createSqliteD1 } from './sqlite-d1';

const POST = { id: 'p1', type: 'text', content: 'Post', channelId: 'ch', userId: 'owner', status: 'published', visibility: 'public', commentsEnabled: true, likes: 0, comments: 0, views: 0, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
const PEOPLE = ['ada', 'ben', 'owner'];
const card = (n: number) => ({ id: `d9335f69-e54b-59ae-a78c-${String(n).padStart(12, '0')}`, source: { kind: 'message', text: 'Welcome.' }, design: { template: 'folio', palette: 0, format: 'square' }, locale: 'en' });
const open: SqliteD1[] = [];
after(() => open.forEach((d1) => d1.db.close()));

function env(settings: Record<string, unknown> = {}) {
	const SEARCH_DB = new SqliteD1();
	open.push(SEARCH_DB);
	return {
		SEARCH_DB,
		NOTIFICATIONS_DB: createSqliteD1(),
		global_settings: new MemoryBucket(settings),
		videos: new MemoryBucket({ v1: videoFixture({ id: 'v1', userId: 'owner', channelId: 'ch', comments: [] }) }),
		community_posts: new MemoryBucket({ 'posts/ch/p1.json': POST }),
		channels: new MemoryBucket({ ch: { id: 'ch', userId: 'owner', name: 'Channel' } }),
		profiles: new MemoryBucket(Object.fromEntries(PEOPLE.map((id) => [id, { id, displayName: id }]))),
		MEDIA_PRIVATE: new MemoryBucket(),
		ADMIN_JOBS_QUEUE: { async send() {} },
		queue: new MemoryQueue(),
		CARD_RENDER_ACCOUNT: '1'.repeat(32),
		CARD_RENDER_TOKEN: 'test',
		CARD_PUBLIC_ORIGIN: 'https://videos.example.test',
	} as any;
}

function ask(e: any, user: string, path: string, body: unknown): Promise<Response> {
	const app = buildApp((r) => {
		r.post('/videos/:id/comments', CommentCreate);
		r.post('/channels/:channelId/posts/:postId/comments', CreatePostComment);
		r.post('/channels/:channelId/posts', CreateCommunityPost);
		r.post('/channels/:channelId/cards', PublishCard);
	}, { userId: user });
	return Promise.resolve(app.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, e));
}
const onVideo = (e: any, user: string, n = 0) => ask(e, user, '/videos/v1/comments', { text: `Comment ${n}` });
const onPost = (e: any, user: string, n = 0) => ask(e, user, '/channels/ch/posts/p1/comments', { content: `Comment ${n}` });
const newPost = (e: any, user: string, n = 0) => ask(e, user, '/channels/ch/posts', { type: 'text', content: `Post ${n}` });
const newCard = (e: any, user: string, n = 0) => ask(e, user, '/channels/ch/cards', card(n));

/** Runs `what` in one minute of the clock, however close the real one is to its end. */
async function inOneMinute<T>(t: any, what: () => Promise<T>): Promise<T> {
	t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 5, 12, 0, 30) });
	return what();
}
const refused = (answers: Response[]) => answers.filter((r) => r.status === 429);

describe('one allowance per person and window', () => {
	it('gives out exactly the limit to requests at the same moment', async () => {
		const { SEARCH_DB: db } = env();
		const taken = await Promise.all(Array.from({ length: 40 }, () => takeFromWindow(db, 'ada', 'op', 'minute', 7, 60_000)));
		assert.equal(taken.filter(Boolean).length, 7);
		assert.equal(await takeFromWindow(db, 'ben', 'op', 'minute', 7, 60_000), true, 'someone else has their own');
		assert.equal(await takeFromWindow(db, 'ada', 'other', 'minute', 7, 60_000), true, 'and so has another action');
		assert.equal(await takeFromWindow(db, 'ada', 'op', 'minute', 7, 119_999), false, 'still the same minute');
		assert.equal(await takeFromWindow(db, 'ada', 'op', 'minute', 7, 120_000), true, 'the next minute starts over');
	});

	it('an instance whose clock is behind does not open the old window again', async () => {
		const { SEARCH_DB: db } = env();
		assert.equal(await takeFromWindow(db, 'ada', 'op', 'minute', 2, 120_000), true);
		assert.equal(await takeFromWindow(db, 'ada', 'op', 'minute', 2, 119_000), true);
		assert.equal(await takeFromWindow(db, 'ada', 'op', 'minute', 2, 120_500), false);
	});

	it('lets the person through when the count fails', async () => {
		const broken = { prepare() { throw new Error('down'); } } as any;
		await assert.rejects(takeFromWindow(broken, 'ada', 'op', 'minute', 1));
		assert.equal(await withinLimit(broken, 'ada', 'op', 'minute', 1), true);
		assert.equal(await withinLimit(undefined, 'ada', 'op', 'minute', 1), true);
	});
});

describe('comments and posts', { concurrency: 1 }, () => {
	it('10 comments a minute, on videos and posts together, sent at once', async (t) => {
		const e = env();
		const answers = await inOneMinute(t, () => Promise.all(Array.from({ length: 24 }, (_, n) => (n % 2 ? onVideo : onPost)(e, 'ada', n))));
		assert.equal(answers.filter((r) => r.ok).length, 10);
		assert.equal(refused(answers).length, 14);
		const [no] = refused(answers);
		assert.equal(no.headers.get('Retry-After'), '60');
		const { code, retryAfter } = (await no.json()) as any;
		assert.deepEqual({ code, retryAfter }, { code: 'rate_limited', retryAfter: 60 }, 'the answer people already get');
		assert.ok((await onVideo(e, 'ben')).ok, 'another person is not held back');
		t.mock.timers.tick(30_000);
		assert.ok((await onVideo(e, 'ada')).ok, 'the next minute is open again');
	});

	it('5 posts a minute, cards among them, sent at once', async (t) => {
		const e = env();
		const answers = await inOneMinute(t, () => Promise.all(Array.from({ length: 12 }, (_, n) => (n % 2 ? newPost : newCard)(e, 'owner', n))));
		assert.equal(answers.filter((r) => r.ok).length, 5, (await Promise.all(answers.map(async (r) => `${r.status}`))).join());
		assert.equal(refused(answers).length, 7);
		assert.ok((await onPost(e, 'owner')).ok, 'comments have their own count');
	});

	it('a lower number set in admin counts here too', async (t) => {
		clearPlatformLimitsCache();
		t.after(() => clearPlatformLimitsCache());
		const e = env({ [EDGE_RATE_LIMITS_KEY]: { limits: { COMMENT_LIMITER: 3 } } });
		const answers = await inOneMinute(t, () => Promise.all(Array.from({ length: 8 }, (_, n) => onPost(e, 'ada', n))));
		assert.equal(answers.filter((r) => r.ok).length, 3);
	});

	it('a count that fails stops nobody', async () => {
		const e = env();
		e.SEARCH_DB.db.exec('DROP TABLE upload_rate_windows');
		for (let n = 0; n < 12; n++) assert.ok((await onPost(e, 'ada', n)).ok);
	});

	for (const [name, call, user] of [['a video comment', onVideo, 'ada'], ['a post comment', onPost, 'ada'], ['a post', newPost, 'owner'], ['a card', newCard, 'owner']] as const) {
		it(`${name} waits for no read of its own to be counted`, async () => {
			const e = env();
			await call(e, user, 1); // the admin's number is in memory from here, as it is behind the middleware
			const trips = new RoundTrips();
			const held = trips.env(e);
			const { result, steps } = await trips.count(() => call(held, user, 2));
			assert.ok(result.ok, String(result.status));
			const beside = steps.filter((round) => round.some((step) => step.includes('INTO upload_rate_windows')));
			assert.equal(beside.length, 1);
			assert.ok(beside[0].length > 1, `counted beside another read: ${JSON.stringify(steps)}`);
		});
	}
});
