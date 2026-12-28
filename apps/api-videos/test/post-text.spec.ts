/**
 * The text of a post of any kind, and a poll's or quiz's question, options and explanation, are shown as they were
 * typed: for new posts, and for ones stored earlier (HTML-escaped), without a backfill. What is stored has no markup
 * in it.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { POST_FIXTURES, POST_KINDS, postSummary, projectPost, shownPost, storedAskedText, storedPostText } from '@al-ummah/shared-types';
import { CreateCommunityPost } from '../src/endpoints/community/create-post';
import { GetCommunityPost } from '../src/endpoints/community/get-post';
import { GetPollResults } from '../src/endpoints/community/get-poll-results';
import { ListCommunityPosts } from '../src/endpoints/community/list-posts';
import { UpdateCommunityPost } from '../src/endpoints/community/update-post';
import { SavedPostAdd, SavedPostsList } from '../src/endpoints/library/liked';
import { listPosts } from '../src/lib/admin/service';
import { toResultItem } from '../src/lib/search/query';
import { loadSocialContent } from '../src/lib/social/content';
import { toScanText, communityPostScanText } from '../src/lib/moderation-scan';
import postsInternal from '../src/routers/posts-internal.router';
import { MemoryBucket, MemoryQueue, buildApp } from './helpers';
import { createSqliteD1 } from './sqlite-d1';

const NOW = '2026-01-01T00:00:00.000Z';
const TYPED = ['Faith & works', 'a &amp; b', '1 < 2 > 0', '"quoted" \'text\'', '<script>alert(1)</script>', '<b>bold</b>', '<img src=x onerror=alert(1)>', '&lt;b&gt;', 'https://x.test/?a=1&copy=2', 'الصبر & الشكر <3'];

function env(posts: Record<string, Record<string, unknown>> = {}) {
	const ids = Object.keys(posts);
	return {
		community_posts: new MemoryBucket({
			...Object.fromEntries(ids.map((id) => [`posts/ch/${id}.json`, { id, channelId: 'ch', userId: 'owner', status: 'published', visibility: 'public', commentsEnabled: true, likes: 0, comments: 0, views: 0, createdAt: NOW, updatedAt: NOW, ...posts[id] }])),
			'posts/ch/index.json': { postIds: ids, lastUpdated: NOW },
		}),
		channels: new MemoryBucket({ ch: { id: 'ch', userId: 'owner', name: 'Channel' } }),
		profiles: new MemoryBucket(),
		queue: new MemoryQueue(),
		NOTIFICATIONS_DB: createSqliteD1(),
		SEARCH_DB: undefined,
	};
}
const app = buildApp((r) => {
	r.get('/channels/:channelId/posts', ListCommunityPosts);
	r.post('/channels/:channelId/posts', CreateCommunityPost);
	r.get('/channels/:channelId/posts/:postId', GetCommunityPost);
	r.put('/channels/:channelId/posts/:postId', UpdateCommunityPost);
	r.get('/channels/:channelId/posts/:postId/results', GetPollResults);
	r.get('/library/saved-posts', SavedPostsList);
	r.post('/library/saved-posts', SavedPostAdd);
}, { userId: 'owner' });
async function call(e: ReturnType<typeof env>, method: string, path: string, body?: unknown): Promise<any> {
	const res = await app.request(path, { method, headers: { 'Content-Type': 'application/json', channelId: 'ch' }, ...(body ? { body: JSON.stringify(body) } : {}) }, e as never);
	const text = await res.text();
	assert.ok(res.status < 300, `${method} ${path}: ${res.status} ${text}`);
	return JSON.parse(text);
}
const stored = async (e: ReturnType<typeof env>, id: string) => JSON.parse(await (await e.community_posts.get(`posts/ch/${id}.json`))!.text());
const poll = (text: string) => ({ type: 'poll', content: text, poll: { question: text, options: [{ text }, { text: 'Other' }], multipleChoice: false } });
const quiz = (text: string) => ({ type: 'quiz', content: text, quiz: { question: text, options: [{ text }, { text: 'Other' }], correctOptionId: 'quiz-option-0', explanation: text } });

/** Stored before the change: escaped once by the sanitizer. */
const OLD_POLL = { type: 'poll', content: 'Faith &amp; works', poll: { question: 'Faith &amp; works', multipleChoice: false, showResults: true, totalVotes: 0, options: [{ id: 'a', text: '1 &lt; 2', votes: 0, percentage: 0 }, { id: 'b', text: 'Hope &amp; fear', votes: 0, percentage: 0 }] } };
const OLD_QUIZ = { type: 'quiz', content: 'Q &amp; A', quiz: { question: 'Q &amp; A', correctOptionId: 'a', explanation: 'R &amp; D', totalAttempts: 0, correctAttempts: 0, options: [{ id: 'a', text: 'X &gt; Y' }, { id: 'b', text: 'Z' }] } };

/** What a create needs beside the fixture's own fields. */
const PICTURE = { url: 'https://images.alummahnow.net/a.jpg', width: 10, height: 10, mimeType: 'image/jpeg', size: 10 };
const MEDIA: Record<string, Record<string, unknown>> = { image: { images: [PICTURE] }, gif: { gif: { ...PICTURE, mimeType: 'image/gif', duration: 1 } }, quiz: { quiz: { question: 'Q', options: [{ text: 'A' }, { text: 'B' }], correctOptionId: 'quiz-option-0' } } };

describe('post text', () => {
	it('of every kind of post comes back exactly as typed, everywhere it is read, and is stored without markup', async () => {
		for (const kind of POST_KINDS) {
			for (const text of TYPED) {
				const e = env();
				const { id: _, channelId: _c, status: _s, likes: _l, comments: _m, createdAt: _a, schemaVersion: _v, visibility: _p, ...fields } = POST_FIXTURES[kind] as Record<string, unknown>;
				const { post } = await call(e, 'POST', '/channels/ch/posts', { ...fields, ...MEDIA[kind], content: text });
				assert.equal(post.type, kind);
				await call(e, 'POST', '/library/saved-posts', { postId: post.id, channelId: 'ch' });
				const reads = {
					created: post,
					one: await call(e, 'GET', `/channels/ch/posts/${post.id}`),
					list: (await call(e, 'GET', '/channels/ch/posts')).posts[0],
					saved: (await call(e, 'GET', '/library/saved-posts')).result.items[0],
					edited: (await call(e, 'PUT', `/channels/ch/posts/${post.id}`, { content: text })).post,
				};
				for (const [where, read] of Object.entries(reads)) assert.equal(read.content, text, `${kind}, ${where}`);
				assert.equal((await listPosts(e as never, {})).items[0].text, text, kind);
				assert.equal((await loadSocialContent({ ...e, PUBLIC_WEB_URL: 'https://x.test' } as never, 'ch', 'post', post.id, { playable: false }))?.text, text, kind);
				assert.doesNotMatch((await stored(e, post.id)).content, /[<>]/, `${kind}: nothing stored can run`);
			}
		}
	});

	it('of every kind stored earlier shows right without a change to it', async () => {
		for (const kind of POST_KINDS) {
			const e = env({ p: { ...POST_FIXTURES[kind], id: 'p', channelId: 'ch', content: '1 &lt; 2 &amp; <b>so on</b>' } });
			const before = JSON.stringify([...e.community_posts.store]);
			assert.equal((await call(e, 'GET', '/channels/ch/posts/p')).content, '1 < 2 & <b>so on</b>', kind);
			assert.equal((await call(e, 'GET', '/channels/ch/posts')).posts[0].content, '1 < 2 & <b>so on</b>', kind);
			assert.equal(JSON.stringify([...e.community_posts.store]), before, 'read only');
		}
	});

	it('of a poll or quiz comes back exactly as typed, and is stored without markup', async () => {
		for (const text of TYPED) {
			const e = env();
			const madePoll = (await call(e, 'POST', '/channels/ch/posts', poll(text))).post;
			const madeQuiz = (await call(e, 'POST', '/channels/ch/posts', quiz(text))).post;
			const listed = (await call(e, 'GET', '/channels/ch/posts')).posts as any[];
			for (const p of [madePoll, await call(e, 'GET', `/channels/ch/posts/${madePoll.id}`), listed.find((x) => x.id === madePoll.id)]) {
				assert.deepEqual([p.content, p.poll.question, p.poll.options[0].text], [text, text, text]);
			}
			for (const q of [madeQuiz, await call(e, 'GET', `/channels/ch/posts/${madeQuiz.id}`), listed.find((x) => x.id === madeQuiz.id)]) {
				assert.deepEqual([q.content, q.quiz.question, q.quiz.options[0].text, q.quiz.explanation], [text, text, text, text]);
			}
			for (const id of [madePoll.id, madeQuiz.id]) {
				const { content, poll: p, quiz: q } = await stored(e, id);
				assert.doesNotMatch(JSON.stringify([content, p, q]), /[<>]/, `${text}: nothing stored can run`);
			}
		}
	});

	it('shows ones stored earlier right, everywhere they are read, and leaves them as they are', async () => {
		const e = env({ p: OLD_POLL, q: OLD_QUIZ });
		const before = JSON.stringify([...e.community_posts.store]);
		await call(e, 'POST', '/library/saved-posts', { postId: 'p', channelId: 'ch' });
		const one = await call(e, 'GET', '/channels/ch/posts/p');
		const saved = (await call(e, 'GET', '/library/saved-posts')).result.items[0];
		const listed = (await call(e, 'GET', '/channels/ch/posts')).posts as any[];
		for (const p of [one, saved, listed.find((x) => x.id === 'p')]) {
			assert.deepEqual([p.content, p.poll.question, ...p.poll.options.map((o: any) => o.text)], ['Faith & works', 'Faith & works', '1 < 2', 'Hope & fear']);
		}
		const q = await call(e, 'GET', '/channels/ch/posts/q');
		assert.deepEqual([q.content, q.quiz.question, q.quiz.options[0].text, q.quiz.explanation], ['Q & A', 'Q & A', 'X > Y', 'R & D']);
		assert.deepEqual((await call(e, 'GET', '/channels/ch/posts/p/results')).options.map((o: any) => o.text), ['1 < 2', 'Hope & fear']);
		assert.deepEqual((await listPosts(e as never, {})).items.map((i) => i.text).sort(), ['Faith & works', 'Q & A']);
		assert.equal((await loadSocialContent({ ...e, PUBLIC_WEB_URL: 'https://x.test' } as never, 'ch', 'post', 'p', { playable: false }))?.text, 'Faith & works');
		assert.equal(JSON.stringify([...e.community_posts.store]), before, 'read only');
	});

	it('an edit answers with the text as typed', async () => {
		const e = env({ p: OLD_POLL });
		const { post } = await call(e, 'PUT', '/channels/ch/posts/p', { content: 'Faith & <works>' });
		assert.deepEqual([post.content, post.poll.question], ['Faith & <works>', 'Faith & works']);
		assert.equal((await stored(e, 'p')).content, 'Faith &amp; &lt;works&gt;');
	});

	it('the safety scan and the website summary read all of the typed text', async () => {
		const e = env();
		const { post } = await call(e, 'POST', '/channels/ch/posts', poll('call <now> & win'));
		const raw = await stored(e, post.id);
		assert.match(toScanText(communityPostScanText(raw), true), /call <now> & win/);
		const internal = await postsInternal.request(`/ch/${post.id}`, {}, e as never);
		assert.equal(postSummary(((await internal.json()) as any).post).poll?.question, 'call <now> & win');
		assert.ok(projectPost(raw));
		const text = (await call(e, 'POST', '/channels/ch/posts', { type: 'text', content: 'call <now> & win' })).post;
		assert.match(toScanText(communityPostScanText(await stored(e, text.id)), true), /call <now> & win/);
		const answer = await postsInternal.request(`/ch/${text.id}`, {}, e as never);
		assert.equal(postSummary(((await answer.json()) as any).post).text, 'call <now> & win');
	});

	it('search results show a post as typed, also one indexed earlier', () => {
		const row = (post: Record<string, unknown>) => ({ id: 'p', payload: JSON.stringify(projectPost({ id: 'p', channelId: 'ch', createdAt: NOW, ...post })!.payload), created_at: 0, views: 0, rank: 0, channel_payload: null });
		assert.equal((toResultItem('post', row(OLD_POLL) as never) as any).post.content, 'Faith & works');
		assert.equal((toResultItem('post', row({ type: 'text', content: 'a &amp; b' }) as never) as any).post.content, 'a & b');
	});

	it('each escape is read once, and the stored post is not changed', () => {
		const post = { type: 'poll', content: storedAskedText('a &amp; <b>'), poll: { question: 'x &amp; y', options: [{ id: '1', text: '&lt;3' }, { id: '2', image: { url: 'u' } }] } };
		const before = JSON.stringify(post);
		assert.deepEqual(shownPost(post), { type: 'poll', content: 'a &amp; <b>', poll: { question: 'x & y', options: [{ id: '1', text: '<3' }, { id: '2', image: { url: 'u' } }] } });
		assert.equal(JSON.stringify(post), before);
		assert.deepEqual(shownPost({ type: 'text', content: storedPostText('&amp;lt; & <b>') }), { type: 'text', content: '&amp;lt; & <b>' });
		assert.deepEqual(shownPost({ type: 'gif' }), { type: 'gif' });
	});
});
