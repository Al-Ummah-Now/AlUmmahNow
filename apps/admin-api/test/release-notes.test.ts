import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseReleaseFeed, releasePulls } from '../src/lib/release-notes-source';

test('reads release feed entries and limits pull links to the release repository', () => {
  const release = parseReleaseFeed('AlUmmahNowTools', `<feed><entry><id>tag:github.com,2008:Repository/12/v1.2.3</id>
    <updated>2026-12-12T12:00:00Z</updated><content type="html">&lt;p&gt;Fixed a failure &amp;amp; a retry.&lt;/p&gt;
    &lt;a href="https://github.com/Al-Ummah-Now/AlUmmahNowTools/pull/12"&gt;Fix retry&lt;/a&gt;</content></entry></feed>`)[0];
  assert.equal(release.tag, 'v1.2.3');
  assert.match(release.body, /Fixed a failure & a retry/);
  assert.deepEqual(releasePulls(release.repo, release.body).map(({ pr }) => pr), [12]);
  assert.deepEqual(parseReleaseFeed('AlUmmahNowTools', '<feed></feed>'), []);
});

test('does not index or announce a bare tag with no production release asset', async (context) => {
  const { consumeReleaseNotes } = await import('../src/lib/release-notes-index');
  const { sqliteD1 } = await import('./d1-sqlite');
  const db = sqliteD1();
  const now = new Date().toISOString();
  const tag = 'v2026.12.12.8';
  const work = { id: `AlUmmahNow:${tag}`, revision: 'fixture' };
  await db.prepare(`INSERT INTO release_notes_jobs (id, revision, state, source, updated_at) VALUES (?, ?, 'queued', ?, ?)`)
    .bind(work.id, work.revision, JSON.stringify({ repo: 'AlUmmahNow', tag, body: 'Release tag', publishedAt: now }), now).run();
  context.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }));
  let acknowledged = false;
  await consumeReleaseNotes({
    queue: 'al-ummah-now-release-notes', messages: [{
      id: work.id, body: work, attempts: 1, ack() { acknowledged = true; },
      retry() { assert.fail('bare tags are not retried as failures'); },
    }],
  }, { REPORTS_DB: db, ENVIRONMENT: 'test' } as Parameters<typeof consumeReleaseNotes>[1]);
  assert.equal(acknowledged, true);
  assert.equal(await db.prepare('SELECT tag FROM release_notes').first(), null);
  assert.equal(await db.prepare('SELECT event_key FROM admin_notifications').first(), null);
});
