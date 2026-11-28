import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PostType } from '@al-ummah/shared-types';
import { PublishCard } from '../src/endpoints/community/cards';
import { CreateCommunityPost } from '../src/endpoints/community/create-post';
import { getJob } from '../src/lib/admin/jobs';
import { runCardPublish } from '../src/lib/cards/publish';
import { buildApp, MemoryBucket } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const channelId = 'ch_posting';
const ownerId = 'usr_poster';
const cardRequest = {
  id: 'd9335f69-e54b-59ae-a78c-50db734b8d50',
  source: { kind: 'message', text: 'Welcome to our community.' },
  design: { template: 'folio', palette: 0, format: 'square' },
  locale: 'en',
};

function setup(userId: string) {
  const app = buildApp((router) => {
    router.post('/channels/:channelId/cards', PublishCard);
    router.post('/channels/:channelId/posts', CreateCommunityPost);
  }, { userId });
  const sql = new SqliteD1();
  const media = new MemoryBucket();
  const originalGet = media.get.bind(media);
  media.get = (async (key: string) => key.startsWith('cards/fonts/')
    ? { size: 1, arrayBuffer: async () => new Uint8Array([1]).buffer }
    : originalGet(key)) as typeof media.get;
  const env = {
    SEARCH_DB: sql,
    channels: new MemoryBucket({ [channelId]: { id: channelId, userId: ownerId, name: 'Community' } }),
    community_posts: new MemoryBucket(),
    MEDIA_PRIVATE: media,
    ADMIN_JOBS_QUEUE: { async send() {} },
    queue: { async send() {} },
    CARD_RENDER_ACCOUNT: '1'.repeat(32),
    CARD_RENDER_TOKEN: 'test',
    CARD_PUBLIC_ORIGIN: 'https://videos.example.test',
  };
  const request = (path: string, body: unknown) => app.request(
    `/channels/${channelId}/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, env,
  );
  return { env, request, sql };
}

test('a channel owner without a creator tier can queue and publish a card', async (t) => {
  const { env, request, sql } = setup(ownerId);
  t.after(() => sql.db.close());
  const response = await request('cards', cardRequest);
  assert.equal(response.status, 202);
  const { id } = await response.json() as { id: string };
  const job = await getJob(env as never, id);
  assert.ok(job);
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array([1]), { headers: { 'Content-Type': 'image/png' } }));
  const outcome = await runCardPublish(env as never, job, { waitUntil() {} });
  assert.equal(outcome.done, true);
  const post = await env.community_posts.get(`posts/${channelId}/${id}.json`);
  assert.equal((await post?.json()).type, PostType.CARDS);
});

test('a user without posting permission receives the same error for cards and text', async (t) => {
  const { request, sql } = setup('usr_bystander');
  t.after(() => sql.db.close());
  const card = await request('cards', cardRequest);
  const text = await request('posts', { type: PostType.TEXT, content: 'Hello' });
  assert.equal(card.status, 403);
  assert.equal(text.status, card.status);
  assert.deepEqual(await card.json(), await text.json());
});
