/**
 * Image review (VR16; docs/specs/VIDEO-REVIEW.md §8): a post with images is held whole until it
 * clears; an avatar or banner waits in pendingImages and never shows to others before it is clean.
 */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MessageType, VIDEO_REVIEW_SETTINGS_KEY, clearVideoReviewSettingsCache, isPostHeldByReview, projectPost, storedPostText } from '@al-ummah/shared-types';
import { applyDesignImageResult } from '../src/lib/channel-design/images';
import { applyImageResult, imageGate, newImagePatch } from '../src/lib/review/images';
import { transformChannelToView } from '../src/lib/transformations';
import { MemoryBucket, MemoryQueue } from './helpers';

beforeEach(() => clearVideoReviewSettingsCache());

function env(mode = 'enforce', allowed = 'true') {
	const global_settings = new MemoryBucket();
	global_settings.store.set(VIDEO_REVIEW_SETTINGS_KEY, JSON.stringify({ mode }));
	return {
		global_settings,
		VIDEO_REVIEW_ALLOWED: allowed,
		MODERATION_QUEUE: new MemoryQueue(),
		queue: new MemoryQueue(),
		channels: new MemoryBucket({ ch1: { id: 'ch1', name: 'C', userId: 'u1', avatarUrl: 'https://images.alummahnow.net/old.jpg' } }),
		profiles: new MemoryBucket({ u1: { id: 'u1', avatarUrl: 'https://images.alummahnow.net/me.jpg' } }),
		community_posts: new MemoryBucket({ 'posts/ch1/p1.json': { id: 'p1', channelId: 'ch1', userId: 'u1', content: 'Hello', status: 'published', visibility: 'public', createdAt: 'x', review: { status: 'checking', reviewId: 'r1', timing: 'pre', since: 'x' } } }),
	};
}

describe('the gate', () => {
	it('mode off or outside production: images apply at once, no scan', async () => {
		const off = await imageGate(env('off') as never);
		assert.deepEqual(newImagePatch(off, 'avatar', 'https://x/new.jpg', undefined), { patch: { avatarUrl: 'https://x/new.jpg' }, reviewId: null });
		clearVideoReviewSettingsCache();
		const qa = await imageGate(env('enforce', 'false') as never);
		assert.equal(qa.holds, false);
		assert.equal(qa.scans, false);
	});
	it('enforce: the new avatar waits in pendingImages; another pending field is kept', async () => {
		const gate = await imageGate(env() as never);
		const r = newImagePatch(gate, 'avatar', 'https://x/new.jpg', { coverUrl: { url: 'b', reviewId: 'rb', since: 's', status: 'checking' } }, 'r9');
		assert.equal(r.reviewId, 'r9');
		assert.equal((r.patch as any).avatarUrl, undefined, 'the live avatar is not replaced yet');
		assert.equal((r.patch as any).pendingImages.avatarUrl.url, 'https://x/new.jpg');
		assert.ok((r.patch as any).pendingImages.coverUrl);
	});
	it('shadow: applied at once, but scanned (recorded only)', async () => {
		const gate = await imageGate(env('shadow') as never);
		const r = newImagePatch(gate, 'banner', 'https://x/b.jpg', undefined);
		assert.deepEqual(r.patch, { coverUrl: 'https://x/b.jpg' });
		assert.ok(r.reviewId);
	});
});

describe('results', () => {
	it('a clean avatar is swapped in; views never carry a pending URL', async () => {
		const e = env();
		e.channels.store.set('ch1', JSON.stringify({ id: 'ch1', name: 'C', userId: 'u1', avatarUrl: 'https://images.alummahnow.net/old.jpg', pendingImages: { avatarUrl: { url: 'https://images.alummahnow.net/new.jpg', reviewId: 'r2', since: 's', status: 'checking' } } }));
		const view = transformChannelToView(e.channels.read('ch1') as never) as Record<string, any>;
		assert.equal(view.avatarUrl, 'https://images.alummahnow.net/old.jpg');
		assert.deepEqual(view.pendingImages, { avatarUrl: 'checking' });
		assert.equal(JSON.stringify(view).includes('new.jpg'), false);
		assert.deepEqual(await applyImageResult(e as never, { subject: 'avatar', subjectId: 'ch1', reviewId: 'r2', result: 'approve' }), { applied: true });
		const ch = e.channels.read('ch1');
		assert.equal(ch.avatarUrl, 'https://images.alummahnow.net/new.jpg');
		assert.equal(ch.pendingImages, undefined);
		// the processor is told, so it makes the channel's share cards with the new avatar (link previews)
		const update = e.queue.messages.find((m: any) => m.type === MessageType.ChannelUpdate);
		assert.ok(update, 'a ChannelUpdate is queued');
		assert.equal(update.payload.channelId, 'ch1');
		assert.equal(update.payload.userId, 'u1');
	});
	it('an NSFW avatar stays pending for a person, then a rejection drops it', async () => {
		const e = env();
		e.profiles.store.set('u1', JSON.stringify({ id: 'u1', avatarUrl: 'https://images.alummahnow.net/me.jpg', pendingImages: { avatarUrl: { url: 'https://images.alummahnow.net/bad.jpg', reviewId: 'r3', since: 's', status: 'checking' } } }));
		await applyImageResult(e as never, { subject: 'profile_picture', subjectId: 'u1', reviewId: 'r3', result: 'hold' });
		assert.equal(e.profiles.read('u1').pendingImages.avatarUrl.status, 'in_review');
		await applyImageResult(e as never, { subject: 'profile_picture', subjectId: 'u1', reviewId: 'r3', result: 'reject', reviewerId: 'rev1' });
		assert.equal(e.profiles.read('u1').avatarUrl, 'https://images.alummahnow.net/me.jpg');
		assert.equal(e.profiles.read('u1').pendingImages, undefined);
		const stale = await applyImageResult(e as never, { subject: 'profile_picture', subjectId: 'u1', reviewId: 'r3', result: 'approve' });
		assert.equal('why' in stale && stale.status, 409);
	});
	it('a held post is withheld (and not searchable) until it clears, then its subscribers are told', async () => {
		const e = env();
		const held = e.community_posts.read('posts/ch1/p1.json');
		assert.equal(isPostHeldByReview(held), true);
		assert.equal(projectPost(held), null, 'not in search while held');
		await applyImageResult(e as never, { subject: 'post', subjectId: 'ch1/p1', reviewId: 'r1', result: 'approve' });
		const post = e.community_posts.read('posts/ch1/p1.json');
		assert.equal(post.review.status, 'approved');
		assert.equal(isPostHeldByReview(post), false);
		assert.equal(e.queue.messages.filter((m: any) => m.type === MessageType.CommunityPostCreated).length, 1);
	});
	it('a rejected post stays withheld and its author is told why', async () => {
		const e = env();
		await applyImageResult(e as never, { subject: 'post', subjectId: 'ch1/p1', reviewId: 'r1', result: 'hold' });
		await applyImageResult(e as never, { subject: 'post', subjectId: 'ch1/p1', reviewId: 'r1', result: 'reject', reviewerId: 'rev1', reasonCode: 'sexual' });
		const post = e.community_posts.read('posts/ch1/p1.json');
		assert.equal(post.review.status, 'rejected');
		assert.equal(isPostHeldByReview(post), true);
		const notice = e.queue.messages.find((m: any) => m.type === MessageType.NotificationCreate);
		assert.equal(notice.payload.notificationKey, 'reviewRejected');
		assert.equal(notice.payload.actionUrl, '/studio/ch1/content/posts');
		assert.equal(e.queue.messages.filter((m: any) => m.type === MessageType.CommunityPostCreated).length, 0);
	});
	it('its author reads the start of the post as typed in the notice', async () => {
		const typed = `Q & A: is 2 < 3? &amp; <b>so</b> ${'&'.repeat(80)}`;
		for (const [result, key] of [['approve', 'reviewApproved'], ['reject', 'reviewRejected']] as const) {
			const e = env();
			e.community_posts.store.set('posts/ch1/p1.json', JSON.stringify({ ...e.community_posts.read('posts/ch1/p1.json'), content: storedPostText(typed) }));
			await applyImageResult(e as never, { subject: 'post', subjectId: 'ch1/p1', reviewId: 'r1', result, reviewerId: 'rev1' });
			const notice = e.queue.messages.find((m: any) => m.type === MessageType.NotificationCreate);
			assert.equal(notice.payload.notificationKey, key);
			assert.equal(notice.payload.params.videoTitle, typed.slice(0, 80));
		}
	});
});

describe('a post under a takedown', () => {
	it('refuses every result: nothing changes and nobody is told', async () => {
		const e = env();
		const was = { ...e.community_posts.read('posts/ch1/p1.json'), status: 'deleted', csamTakedown: { caseId: 'c1', at: 'x' } };
		e.community_posts.store.set('posts/ch1/p1.json', JSON.stringify(was));
		for (const result of ['approve', 'hold', 'reject'] as const) {
			const r = await applyImageResult(e as never, { subject: 'post', subjectId: 'ch1/p1', reviewId: 'r1', result, reviewerId: 'rev1' });
			assert.deepEqual(r, { applied: false, status: 409, why: 'not the current review' });
		}
		assert.deepEqual(e.community_posts.read('posts/ch1/p1.json'), was);
		assert.equal(e.queue.messages.length, 0);
	});
});

describe('a result that comes late, or again', () => {
	const HOUR = 3_600_000;
	const at = (hoursAgo: number) => new Date(Date.now() - hoursAgo * HOUR).toISOString();
	const KEY = 'posts/ch1/p1.json';
	const REQ = { subject: 'post', subjectId: 'ch1/p1', reviewId: 'r1' } as const;
	function waiting(over: Record<string, unknown> = {}, review: Record<string, unknown> = {}) {
		const e = env();
		const post = { ...e.community_posts.read(KEY), createdAt: at(5), updatedAt: at(5), images: [{ url: 'https://images.alummahnow.net/new.jpg' }], ...over, review: { status: 'checking', reviewId: 'r1', timing: 'pre', since: at(5), ...review } };
		e.community_posts.store.set(KEY, JSON.stringify(post));
		return { e, post, now: () => e.community_posts.read(KEY), types: () => e.queue.messages.map((m: any) => m.type) };
	}

	it('releases the post with its own date; followers hear of it only within 2 days', async () => {
		for (const [hours, told] of [[47, MessageType.CommunityPostCreated], [49, MessageType.CommunityPostUpdated]] as const) {
			const t = waiting({ createdAt: at(hours) });
			assert.deepEqual(await applyImageResult(t.e as never, { ...REQ, result: 'approve' }), { applied: true });
			assert.equal(t.now().review.status, 'approved');
			assert.equal(t.now().createdAt, t.post.createdAt);
			assert.deepEqual(t.types(), [told], `${hours} hours`);
			assert.deepEqual(await applyImageResult(t.e as never, { ...REQ, result: 'approve' }), { applied: true, unchanged: true });
			assert.equal(t.types().length, 1, 'once');
		}
	});
	it("a person's approval of an old post tells followers, as before", async () => {
		const t = waiting({ createdAt: at(100) }, { status: 'in_review' });
		await applyImageResult(t.e as never, { ...REQ, result: 'approve', reviewerId: 'rev1' });
		assert.ok(t.types().includes(MessageType.CommunityPostCreated));
	});
	it('changes nothing after a decision, after a hold, or for another check', async () => {
		for (const status of ['rejected', 'in_review', 'approved']) {
			for (const result of ['approve', 'hold'] as const) {
				const t = waiting({}, { status });
				assert.deepEqual(await applyImageResult(t.e as never, { ...REQ, result }), { applied: true, unchanged: true });
				assert.deepEqual(t.now(), t.post);
				assert.equal(t.e.queue.messages.length, 0);
			}
		}
		const t = waiting({}, { reviewId: 'newer' });
		const r = await applyImageResult(t.e as never, { ...REQ, result: 'approve' });
		assert.equal('why' in r && r.status, 409);
		assert.deepEqual(t.now(), t.post);
	});
	it('a post edited since is checked again as it is now, never released on the old result', async () => {
		const t = waiting({ updatedAt: at(1) });
		const r = await applyImageResult(t.e as never, { ...REQ, result: 'approve' });
		assert.equal('why' in r && r.status, 409);
		const [scan] = t.e.MODERATION_QUEUE.messages as any[];
		assert.equal(scan.type, MessageType.ImageReviewScan);
		assert.deepEqual(scan.payload.images, ['https://images.alummahnow.net/new.jpg']);
		assert.equal(t.now().review.status, 'checking');
		assert.equal(t.now().review.reviewId, scan.payload.reviewId);
		assert.notEqual(scan.payload.reviewId, 'r1');
		assert.equal(t.e.queue.messages.length, 0);
		assert.deepEqual(await applyImageResult(t.e as never, { ...REQ, reviewId: scan.payload.reviewId, result: 'approve' }), { applied: true });
	});
	it('an edited post that cannot be checked again keeps waiting, and the result is not taken', async () => {
		const t = waiting({ updatedAt: at(1) });
		t.e.MODERATION_QUEUE.send = async () => { throw new Error('down'); };
		const r = await applyImageResult(t.e as never, { ...REQ, result: 'approve' });
		assert.equal('why' in r && r.status, 503);
		assert.deepEqual(t.now(), t.post);
	});
	it('a deleted post stays deleted, and nobody is told', async () => {
		for (const [result, answer] of [['approve', { applied: true }], ['hold', { applied: true, unchanged: true }]] as const) {
			const t = waiting({ status: 'deleted' });
			assert.deepEqual(await applyImageResult(t.e as never, { ...REQ, result }), answer);
			assert.equal(t.now().status, 'deleted');
			assert.equal(t.e.queue.messages.length, 0);
		}
	});
	it('a picture held for a person is not released, nor held twice', async () => {
		const e = env();
		const held = { id: 'u1', avatarUrl: 'old', pendingImages: { avatarUrl: { url: 'new', reviewId: 'r3', since: 's', status: 'in_review' } } };
		e.profiles.store.set('u1', JSON.stringify(held));
		for (const result of ['approve', 'hold'] as const) assert.deepEqual(await applyImageResult(e as never, { subject: 'profile_picture', subjectId: 'u1', reviewId: 'r3', result }), { applied: true, unchanged: true });
		assert.deepEqual(e.profiles.read('u1'), held);
	});
	it('a design image a person rejected stays rejected; one that waits is approved', async () => {
		const image = (status: string) => ({ id: 'img_1', url: 'https://images.alummahnow.net/channel-design/ch1/img_1.jpg', alt: '', contentType: 'image/jpeg', bytes: 1, width: null, height: null, status, createdAt: 'x', reviewId: 'r4' });
		const channel_sections = new MemoryBucket({ 'design/ch1/images.json': [image('rejected')] });
		assert.deepEqual(await applyDesignImageResult({ channel_sections } as never, 'ch1', 'r4', 'approve'), { applied: true, unchanged: true });
		assert.equal(channel_sections.read('design/ch1/images.json')[0].status, 'rejected');
		channel_sections.store.set('design/ch1/images.json', JSON.stringify([image('pending')]));
		assert.deepEqual(await applyDesignImageResult({ channel_sections } as never, 'ch1', 'r4', 'approve'), { applied: true });
		assert.equal(channel_sections.read('design/ch1/images.json')[0].status, 'approved');
	});
});
