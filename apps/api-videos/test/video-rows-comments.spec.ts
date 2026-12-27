import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { feedItem } from '../src/lib/ranking/sectionResponse';
import { publicVideoFields, transformVideoToView } from '../src/lib/transformations';
import { commentFixture, videoFixture } from './helpers';

const video = () => videoFixture({
	id: 'v1',
	isPublic: true,
	comments: [
		commentFixture('shown', { replies: [commentFixture('reply'), commentFixture('reply-held', { status: 'held' }), commentFixture('reply-gone', { isDeleted: true })] }),
		commentFixture('held', { status: 'held' }),
		commentFixture('hidden', { isHidden: true }),
		commentFixture('gone', { isDeleted: true }),
	],
});

describe('comments in video answers', () => {
	it('a list row has no comments, only their number', () => {
		assert.equal('comments' in publicVideoFields(video() as never), false);
		const item = feedItem(video() as never);
		assert.equal('comments' in item, false);
		assert.equal(item.commentsCount, 1);
	});

	it("a video's own page has its published comments and replies only", () => {
		const view = transformVideoToView(video() as never, null) as any;
		assert.deepEqual(view.comments.map((c: any) => c.id), ['shown']);
		assert.deepEqual(view.comments[0].replies.map((c: any) => c.id), ['reply']);
		assert.equal(view.commentsCount, 1);
	});
});
