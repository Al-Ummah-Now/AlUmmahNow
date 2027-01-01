/** What the review page gets of a post (docs/specs/VIDEO-REVIEW.md §8): its text and pictures in the version under review, from api-videos. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { getReview } from '../src/lib/review/queue';
import { sqliteD1 } from './d1-sqlite';

const POST = { id: 'p1', channelId: 'ch1', ownerId: 'u1', title: 'Cards', text: 'After', pictures: ['https://images.alummahnow.net/a.jpg'], edit: true, currentStatus: 'in_review' };

function setup(answer: () => Response, files = () => new Response('{}', { status: 404 })) {
  const db = sqliteD1();
  const asked: string[] = [];
  const row = { id: 'r1', subject_type: 'post', subject_id: 'ch1/p1', channel_id: 'ch1', owner_id: 'u1', status: 'in_review', mode: 'enforce', timing: 'pre', created_at: 'x', updated_at: 'x' };
  db.prepare(`INSERT INTO content_reviews (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).bind(...Object.values(row)).run();
  const VIDEOS = {
    fetch: async (url: RequestInfo) => {
      const { pathname, search } = new URL(String(url));
      if (pathname === '/internal/review/picture-files') return files();
      if (!pathname.startsWith('/internal/review/post/')) return Response.json({ success: true, result: { items: [], users: [] } });
      asked.push(pathname + search);
      return answer();
    },
  };
  return { asked, read: () => getReview({ REPORTS_DB: db, VIDEOS, INTERNAL_API_KEY: 'k' } as never, { id: 'rev1', roles: ['content_reviewer'] } as never, 'r1') };
}

it('the version this review is about', async () => {
  const t = setup(() => Response.json({ success: true, result: POST }));
  const { subject } = await t.read();
  assert.deepEqual(t.asked, ['/internal/review/post/ch1/p1?reviewId=r1']);
  assert.deepEqual(subject, { id: 'p1', title: 'Cards', description: 'After', tags: [], channelId: 'ch1', ownerId: 'u1', currentStatus: 'in_review', pictures: POST.pictures, edit: true });
});

it('the page still opens when the post is gone or cannot be read', async () => {
  for (const status of [404, 500]) {
    const { subject, review } = await setup(() => new Response('{}', { status })).read();
    assert.equal(subject, null);
    assert.equal(review.id, 'r1');
  }
});

it('where to load a picture whose clear file is private; an older api-videos has none', async () => {
  const signed = { [POST.pictures[0]!]: 'https://media.alummahnow.net/priv/t/pictures/r/clear.jpg' };
  const post = () => Response.json({ success: true, result: POST });
  assert.deepEqual((await setup(post, () => Response.json({ success: true, result: { files: signed } })).read()).pictureFiles, signed);
  assert.deepEqual((await setup(post).read()).pictureFiles, {});
});
