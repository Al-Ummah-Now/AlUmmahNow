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
  const flags = ['v0.1.0-preview.3', 'v0.1.0', 'admin-windows-v0.2.0'].map((tag) => parseReleaseFeed('AlUmmahNowDesktop',
    `<feed><entry><id>tag:github.com,2008:Repository/12/${tag}</id><updated>2026-12-12T12:00:00Z</updated></entry></feed>`)[0].prerelease);
  assert.deepEqual(flags, [true, undefined, undefined]);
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

test('caps inline indexing jobs and displays only logs from the current attempt', async () => {
  const { Hono } = await import('hono');
  const { default: router } = await import('../src/routers/release-notes.router');
  const { sqliteD1 } = await import('./d1-sqlite');
  const db = sqliteD1();
  const app = new Hono<{ Variables: { auth: { userId: string; roles: string[] } } }>();
  app.use('*', async (c, next) => {
    c.set('auth', { userId: 'test', roles: [c.req.header('test-role') ?? 'Admin'] });
    await next();
  });
  app.route('/', router);
  const now = new Date().toISOString();
  for (let index = 0; index < 9; index++) {
    await db.prepare(`INSERT INTO release_notes_jobs (id, revision, state, attempt, updated_at) VALUES (?, 'fixture', 'failed', 2, ?)`)
      .bind(`job-${index}`, now).run();
  }
  for (const [state, attempt, reason] of [['failed', 2, 'old execution'], ['retrying', 1, 'old attempt'], ['running', 2, null], ['failed', 2, 'current failure']] as const) {
    await db.prepare('INSERT INTO release_notes_job_log (job_id, state, attempt, reason, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind('job-8', state, attempt, reason, now).run();
  }
  const read = async (query: string) => {
    const response = await app.request(`/?${query}`, {}, { REPORTS_DB: db });
    assert.equal(response.status, 200);
    return (await response.json()).result;
  };
  const preview = await read('job=job-8');
  assert.equal(preview.jobCount, 9);
  assert.equal(preview.jobs.length, 5);
  assert.equal(preview.jobs[0].id, 'job-8');
  assert.deepEqual(preview.jobs[0].logs.map((log: { reason: string | null }) => log.reason), ['current failure', null]);
  assert.equal((await read('jobsPage=0')).jobs.length, 9);

  const moderator = { headers: { 'test-role': 'Moderator' } };
  const view = await app.request('/?jobsPage=0', moderator, { REPORTS_DB: db });
  assert.equal(view.status, 200);
  const { result } = await view.json();
  assert.equal(result.jobCount, 0);
  assert.deepEqual(result.jobs, []);
  for (const [path, method] of [['/check', 'POST'], ['/copy', 'PUT']]) {
    const response = await app.request(path, { ...moderator, method }, { REPORTS_DB: db });
    assert.equal(response.status, 403);
  }
});
