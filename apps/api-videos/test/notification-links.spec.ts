/** The page a stored notification opens: a reply on a post opens the post, a new subscriber the channel's page. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MessageType } from '@al-ummah/shared-types';
import { CreatePostComment } from '../src/endpoints/community/post-comment-create';
import { SubscriptionCreate } from '../src/endpoints/channel/SubscriptionCreate';
import { MemoryBucket, MemoryQueue, buildApp } from './helpers';
import { createSqliteD1 } from './sqlite-d1';

const NOW = '2026-01-01T00:00:00.000Z';
const env = () => ({
	community_posts: new MemoryBucket({
		'posts/ch/p1.json': { id: 'p1', channelId: 'ch', userId: 'owner', type: 'text', content: 'Post', status: 'published', visibility: 'public', commentsEnabled: true, likes: 0, comments: 0, views: 0, createdAt: NOW, updatedAt: NOW },
	}),
	channels: new MemoryBucket({ ch: { id: 'ch', userId: 'owner', name: 'Channel', subscriptions: [] } }),
	profiles: new MemoryBucket({ first: { id: 'first', displayName: 'First' }, second: { id: 'second', displayName: 'Second' } }),
	queue: new MemoryQueue(),
	global_settings: new MemoryBucket(),
	NOTIFICATIONS_DB: createSqliteD1(),
});
const as = (userId: string) =>
	buildApp((r: any) => {
		r.post('/api/channels/:channelId/posts/:postId/comments', CreatePostComment);
		r.post('/api/channels/:id/subscriptions', SubscriptionCreate);
	}, { userId });
const post = (body?: unknown) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });

async function notice(e: any, key: string) {
	for (let i = 0; i < 50; i++) {
		const found = e.queue.messages.find((m: any) => m.type === MessageType.NotificationCreate && m.payload.notificationKey === key);
		if (found) return found.payload;
		await new Promise((done) => setTimeout(done, 10));
	}
	throw new Error(`no ${key} notification`);
}

describe('what a notification opens', () => {
	it('a reply on a post opens the post', async () => {
		const e = env();
		const url = '/api/channels/ch/posts/p1/comments';
		const first = await as('first').request(url, post({ content: 'Salam' }), e);
		assert.equal(first.status, 201, await first.clone().text());
		const { comment } = (await first.json()) as any;
		const reply = await as('second').request(url, post({ content: 'Wa alaykum as-salam', parentCommentId: comment.id }), e);
		assert.equal(reply.status, 201, await reply.clone().text());
		const sent = await notice(e, 'commentReply');
		assert.equal(sent.recipientUserId, 'first');
		assert.equal(sent.actionUrl, '/post/p1');
	});

	it('a new subscriber opens the channel', async () => {
		const e = env();
		const res = await as('second').request('/api/channels/ch/subscriptions', post(), e);
		assert.equal(res.status, 201, await res.clone().text());
		assert.equal((await notice(e, 'newSubscriber')).actionUrl, '/channels/ch');
	});
});
