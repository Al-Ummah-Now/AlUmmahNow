/**
 * An edit that brings new pictures to a post (docs/specs/VIDEO-REVIEW.md §8): people keep seeing the post as it was, and
 * no answer, message or index outside the check itself has the new picture's address, or that an edit waits.
 */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { POST_PICTURES_MAX, MessageType, VIDEO_REVIEW_SETTINGS_KEY, clearVideoReviewSettingsCache, projectPost } from '@al-ummah/shared-types';
import { GetCommunityPost } from '../src/endpoints/community/get-post';
import { ListCommunityPosts } from '../src/endpoints/community/list-posts';
import { UpdateCommunityPost } from '../src/endpoints/community/update-post';
import { SavedPostsList } from '../src/endpoints/library/liked';
import { savePost } from '../src/lib/library';
import postsInternal from '../src/routers/posts-internal.router';
import { loadSocialContent } from '../src/lib/social/content';
import { applyImageResult, postReviewSubject } from '../src/lib/review/images';
import { deletePostEdits, withWaitingEdit } from '../src/lib/review/post-edits';
import { postImageUrls } from '../src/lib/community/postImages';
import { MemoryBucket, MemoryQueue, buildApp } from './helpers';
import { createSqliteD1 } from './sqlite-d1';

const OWNER = 'owner';
const KEY = 'posts/ch/p1.json';
const picture = (name: string) => `https://images.alummahnow.net/community/ch/${name}`;
const OLD = picture('old.jpg');
const NEW = picture('new-one.jpg');
const slide = (url: string, i = 0) => ({ id: `s${i}`, image: { url, alt: 'A card', width: 10, height: 10 }, heading: null, body: null, position: 'bottom' });
const stored = (over: Record<string, unknown> = {}) => ({
	id: 'p1', channelId: 'ch', userId: OWNER, type: 'cards', locale: 'en', title: 'Cards', content: 'Before', slides: [slide(OLD)], status: 'published', visibility: 'public',
	commentsEnabled: true, likes: 0, comments: 0, views: 0, shares: 0, pinned: false, channelName: 'Channel', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
	review: { status: 'approved', reviewId: 'r0', timing: 'pre', since: '2026-01-01T00:00:00.000Z' }, ...over,
});

function setup(post = stored(), { mode = 'enforce', passed = [OLD] as string[], queueDown = false } = {}) {
	const community_posts = new MemoryBucket({ [KEY]: post, 'posts/ch/index.json': { postIds: ['p1'], lastUpdated: 'x' }, ...(passed.length ? { 'post-edits/ch/p1/passed.json': { pictures: passed } } : {}) });
	const env = {
		community_posts,
		channels: new MemoryBucket({ ch: { id: 'ch', userId: OWNER, name: 'Channel' }, other: { id: 'other', userId: 'reader', name: 'Reader' } }),
		queue: new MemoryQueue(),
		MODERATION_QUEUE: queueDown ? { send: async () => { throw new Error('down'); } } : new MemoryQueue(),
		global_settings: new MemoryBucket({ [VIDEO_REVIEW_SETTINGS_KEY]: { mode } }),
		VIDEO_REVIEW_ALLOWED: 'true',
		NOTIFICATIONS_DB: createSqliteD1(),
	};
	const app = (userId?: string) => buildApp((r: any) => {
		r.get('/api/channels/:channelId/posts', ListCommunityPosts);
		r.get('/api/channels/:channelId/posts/:postId', GetCommunityPost);
		r.put('/api/channels/:channelId/posts/:postId', UpdateCommunityPost);
		r.get('/api/library/saved-posts', SavedPostsList);
	}, userId ? { userId } : undefined);
	const read = async (path: string, userId?: string) => (await app(userId).request(path, {}, env)).json() as Promise<any>;
	const edit = (body: Record<string, unknown>) => app(OWNER).request('/api/channels/ch/posts/p1', { method: 'PUT', headers: { 'Content-Type': 'application/json', channelId: 'ch' }, body: JSON.stringify(body) }, env);
	const scans = () => (env.MODERATION_QUEUE as MemoryQueue).messages.filter((m: any) => m.type === MessageType.ImageReviewScan).map((m: any) => m.payload);
	const now = () => community_posts.read(KEY);
	const result = (reviewId: string, value: 'approve' | 'hold' | 'reject', reviewerId?: string) => applyImageResult(env as never, { subject: 'post', subjectId: 'ch/p1', reviewId, result: value, ...(reviewerId ? { reviewerId } : {}) });
	const copies = () => [...community_posts.store.keys()].filter((k) => k.startsWith('post-edits/') && !k.endsWith('passed.json'));
	return { env, read, edit, scans, now, result, copies };
}
type Setup = ReturnType<typeof setup>;
const twoSlides = { content: 'After', slides: [slide(OLD), slide(NEW, 1)] };

beforeEach(() => clearVideoReviewSettingsCache());

/** Everything that people, apps, the website, search, notifications and the social accounts are given of the post */
async function everythingPublic(t: Setup) {
	const { env } = t;
	await savePost(env.NOTIFICATIONS_DB as never, 'reader', 'p1', 'ch');
	const [byAnyone, byReader, listed, listedToReader, liked, website, digest, social] = await Promise.all([
		t.read('/api/channels/ch/posts/p1'),
		t.read('/api/channels/ch/posts/p1?version=waiting', 'reader'),
		t.read('/api/channels/ch/posts'),
		t.read('/api/channels/ch/posts', 'reader'),
		t.read('/api/library/saved-posts', 'reader'),
		postsInternal.request('/ch/p1', {}, env as never).then((r) => r.json()),
		postsInternal.request('/ch', {}, env as never).then((r) => r.json()),
		loadSocialContent(env as never, 'ch', 'post', 'p1'),
	]);
	assert.equal(byAnyone.content, 'Before');
	assert.equal(listed.posts.length, 1);
	assert.equal(liked.result.items.length, 1);
	assert.equal((website as any).post.id, 'p1');
	assert.ok(social, 'the social accounts read the post');
	return { byAnyone, byReader, listed, listedToReader, liked, website, digest, social, search: projectPost(t.now()), messages: env.queue.messages, post: t.now().slides };
}

describe('an edit with a new picture', () => {
	for (const state of ['checking', 'in_review'] as const) {
		it(`reaches nobody while it is ${state}: neither the picture nor that an edit waits`, async () => {
			const t = setup();
			assert.equal((await t.edit(twoSlides)).status, 200);
			if (state === 'in_review') await t.result(t.scans()[0].reviewId, 'hold');
			assert.equal(t.now().editReview.status, state);
			for (const [where, answer] of Object.entries(await everythingPublic(t))) {
				const text = JSON.stringify(answer);
				assert.ok(!text.includes('new-one'), `${where} has the picture's address`);
				assert.ok(!text.includes('editReview'), `${where} says that an edit waits`);
				assert.ok(!text.includes('After'), `${where} has the new text`);
			}
			assert.ok(!JSON.stringify(t.now()).includes('new-one'), 'the post itself does not have it, so nothing that reads it can show it');
			assert.equal(t.now().updatedAt, '2026-01-01T00:00:00.000Z');
		});
	}

	it('is told to those who manage the posts, who go on from it', async () => {
		const t = setup();
		const answer = (await (await t.edit(twoSlides)).json()) as any;
		assert.deepEqual(Object.keys(answer.post.editReview).sort(), ['since', 'status']);
		assert.equal((await t.read('/api/channels/ch/posts', OWNER)).posts[0].editReview.status, 'checking');
		const shown = await t.read('/api/channels/ch/posts/p1', OWNER);
		assert.equal(shown.content, 'Before');
		assert.equal(shown.editReview.status, 'checking');
		const waiting = await t.read('/api/channels/ch/posts/p1?version=waiting', OWNER);
		assert.equal(waiting.content, 'After');
		assert.equal(waiting.slides.length, 2);
	});

	it('is checked for its new picture only, a moment after it is saved', async () => {
		const t = setup();
		await t.edit(twoSlides);
		assert.equal(t.scans().length, 1);
		assert.deepEqual(t.scans()[0].images, [NEW]);
		assert.match(t.scans()[0].text, /After/);
	});

	it('is on the post once it passed, and is announced as an edit, not as a new post', async () => {
		const t = setup();
		await t.edit(twoSlides);
		const { reviewId } = t.scans()[0];
		assert.deepEqual(await t.result(reviewId, 'approve'), { applied: true });
		assert.equal(t.now().content, 'After');
		assert.deepEqual(postImageUrls(t.now()), [OLD, NEW]);
		assert.equal(t.now().editReview, undefined);
		assert.equal(t.now().review.reviewId, 'r0');
		assert.deepEqual(t.copies(), []);
		assert.deepEqual(t.env.queue.messages.map((m: any) => m.type), [MessageType.CommunityPostUpdated]);
		// The same pictures again, in another order: nothing to check
		await t.edit({ slides: [slide(NEW), slide(OLD, 1)] });
		assert.equal(t.scans().length, 1);
		assert.deepEqual(postImageUrls(t.now()), [NEW, OLD]);
		// The result comes again: nothing waits for it
		assert.equal('status' in (await t.result(reviewId, 'approve')), true);
	});

	it('waits for a person when it is held, and their decision ends it and is told to the author', async () => {
		for (const [decision, content] of [['approve', 'After'], ['reject', 'Before']] as const) {
			const t = setup();
			await t.edit(twoSlides);
			const { reviewId } = t.scans()[0];
			assert.deepEqual(await t.result(reviewId, 'hold'), { applied: true });
			assert.deepEqual(await t.result(reviewId, 'hold'), { applied: true, unchanged: true }, 'a result that comes again tells nobody twice');
			assert.deepEqual(await t.result(reviewId, 'approve'), { applied: true, unchanged: true }, 'only a person ends it now');
			assert.equal(t.now().content, 'Before');
			await t.result(reviewId, decision, 'rev1');
			assert.equal(t.now().content, content);
			assert.equal(t.now().editReview, undefined);
			assert.equal(t.now().review.status, 'approved', 'the post stays public');
			assert.deepEqual(t.copies(), []);
			const told = t.env.queue.messages.filter((m: any) => m.type === MessageType.NotificationCreate);
			assert.deepEqual(told.map((m: any) => m.payload.notificationKey), [decision === 'approve' ? 'reviewApproved' : 'reviewRejected']);
		}
	});

	it('is replaced by the next edit, which keeps what it does not change', async () => {
		const t = setup();
		await t.edit(twoSlides);
		const first = t.scans()[0].reviewId;
		await t.edit({ title: 'New title' });
		const [, second, closed] = t.scans();
		assert.equal(second.closed ? closed.reviewId : second.reviewId, t.now().editReview.reviewId);
		assert.ok(t.scans().some((s: any) => s.closed && s.reviewId === first), 'the first review leaves the queue');
		assert.equal(t.copies().length, 1);
		assert.equal((await t.result(first, 'approve') as any).status, 409);
		assert.deepEqual((await t.result(first, 'approve', 'rev1') as any).edited, { waits: true }, 'their reviewer is told why');
		assert.equal(t.now().content, 'Before');
		await t.result(t.now().editReview.reviewId, 'approve');
		assert.deepEqual([t.now().title, t.now().content, postImageUrls(t.now())], ['New title', 'After', [OLD, NEW]]);
	});

	it('that takes the new picture out again is on the post at once, and nothing waits', async () => {
		const t = setup();
		await t.edit(twoSlides);
		await t.edit({ content: 'Later', slides: [slide(OLD)] });
		assert.equal(t.now().content, 'Later');
		assert.equal(t.now().editReview, undefined);
		assert.deepEqual(t.copies(), []);
	});

	it('changes who sees the post at once', async () => {
		const t = setup();
		await t.edit({ ...twoSlides, visibility: 'subscribers' });
		assert.equal(t.now().visibility, 'subscribers');
		assert.equal(t.now().content, 'Before');
		assert.deepEqual((t.env.queue.messages[0] as any).payload.updatedFields, ['visibility']);
	});

	it('is not saved when its check cannot be asked for', async () => {
		const t = setup(stored(), { queueDown: true });
		const before = JSON.stringify(t.now());
		const response = await t.edit(twoSlides);
		assert.equal(response.status, 503);
		assert.equal(JSON.stringify(t.now()), before);
		assert.deepEqual(t.copies(), []);
	});
});

describe('which edits are checked', () => {
	it('a post from before pictures were remembered has all of them checked, once', async () => {
		const t = setup(stored(), { passed: [] });
		await t.edit(twoSlides);
		assert.deepEqual(t.scans()[0].images, [OLD, NEW]);
	});

	it('an edit of the text alone is not, and goes on the post at once', async () => {
		const t = setup();
		await t.edit({ content: 'After' });
		assert.equal(t.scans().length, 0);
		assert.equal(t.now().content, 'After');
	});

	it('with the check off nothing waits; where it only records, the edit is there at once and the new picture is looked at', async () => {
		for (const [mode, images] of [['off', undefined], ['shadow', [NEW]]] as const) {
			clearVideoReviewSettingsCache();
			const t = setup(stored(), { mode, passed: [] });
			await t.edit(twoSlides);
			assert.equal(t.now().content, 'After');
			assert.equal(t.now().editReview, undefined);
			assert.deepEqual(t.scans()[0]?.images, images);
		}
	});

	it('an article: the cover and every picture its text shows', async () => {
		const article = (body: string, cover: string | null) => ({ title: 'Article', excerpt: null, body, cover: cover ? { url: cover, alt: 'Cover', width: 10, height: 10 } : null });
		const t = setup(stored({ type: 'article', slides: undefined, article: article(`![a](${OLD})`, null) }));
		await t.edit({ article: article(`![a](${OLD})\n\n![b](${NEW})`, picture('cover.jpg')) });
		assert.deepEqual([...t.scans()[0].images].sort(), [picture('cover.jpg'), NEW].sort());
		assert.ok(!JSON.stringify(t.now()).includes('new-one'));
	});

	it('quiz pictures are pictures of the post', () => {
		assert.deepEqual(postImageUrls({ quiz: { options: [{ id: 'a', text: 'A', image: { url: NEW } }, { id: 'b', text: 'B' }] } } as never), [NEW]);
	});

	it('more pictures than a check looks at are named, and a person decides', async () => {
		const many = Array.from({ length: POST_PICTURES_MAX + 1 }, (_, i) => `![x](${picture(`m${i}.jpg`)})`).join('\n\n');
		const t = setup(stored({ type: 'article', slides: undefined, article: { title: 'Article', body: 'Text' } }), { passed: [] });
		await t.edit({ article: { title: 'Article', excerpt: null, body: many, cover: null } });
		assert.equal(t.scans()[0].images.length, POST_PICTURES_MAX);
		assert.equal(t.scans()[0].tooMany, true);
	});
});

describe('an edit of a post that nobody sees yet', () => {
	it('scheduled: the post takes the edit and waits with it', async () => {
		const t = setup(stored({ status: 'scheduled', scheduledAt: '2099-01-01T00:00:00.000Z' }));
		await t.edit(twoSlides);
		assert.equal(t.now().content, 'After');
		assert.equal(t.now().review.status, 'checking');
		assert.equal(t.now().review.reviewId, t.scans()[0].reviewId);
		assert.deepEqual(t.copies(), []);
	});

	it('held for a person: what they approve is checked again when it changed after they opened it', async () => {
		const t = setup(stored({ review: { status: 'in_review', reviewId: 'r1', timing: 'pre', since: '2026-01-01T00:00:00.000Z' } }));
		await t.edit(twoSlides);
		assert.ok(t.now().review.editedAt);
		assert.deepEqual((await t.result('r1', 'approve', 'rev1') as any).edited, { waits: true });
		assert.equal(t.now().review.status, 'checking');
		assert.deepEqual(t.scans().find((s: any) => !s.closed).images, [NEW]);
		await t.result(t.now().review.reviewId, 'approve');
		assert.equal(t.now().review.status, 'approved');
	});
});

describe('the copy of a waiting edit', () => {
	it('is what the reviewer sees, and says that it is an edit', async () => {
		const t = setup();
		await t.edit(twoSlides);
		const subject = await postReviewSubject(t.env as never, 'ch', 'p1', t.scans()[0].reviewId);
		assert.equal(subject?.edit, true);
		assert.deepEqual(subject?.pictures, [OLD, NEW]);
		assert.match(subject!.text, /After/);
		const other = await postReviewSubject(t.env as never, 'ch', 'p1', 'r0');
		assert.equal(other?.edit, false);
		assert.deepEqual(other?.pictures, [OLD]);
	});

	it('is not applied to a post under a takedown', async () => {
		const t = setup();
		await t.edit(twoSlides);
		const { reviewId } = t.scans()[0];
		t.env.community_posts.store.set(KEY, JSON.stringify({ ...t.now(), csamTakedown: { caseId: 'c1', at: 'x' } }));
		assert.deepEqual(await t.result(reviewId, 'approve', 'rev1'), { applied: false, status: 409, why: 'not the current review' });
		assert.equal(t.now().content, 'Before');
		assert.equal(await postReviewSubject(t.env as never, 'ch', 'p1', reviewId), null);
	});

	it('counts for what has to know every picture of a post, and goes with the post', async () => {
		const t = setup();
		await t.edit(twoSlides);
		assert.ok(JSON.stringify(await withWaitingEdit(t.env.community_posts as never, t.now(), 'ch', 'p1')).includes('new-one'));
		await deletePostEdits(t.env.community_posts as never, 'ch', 'p1');
		assert.deepEqual([...t.env.community_posts.store.keys()].filter((k) => k.startsWith('post-edits/')), []);
	});
});
