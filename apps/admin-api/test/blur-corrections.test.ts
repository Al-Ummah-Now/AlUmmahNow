/** /api/blur-corrections: for reviewers only; who looked and who decided is in the audit log before the answer. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import router from '../src/routers/blurCorrections.router';
import { sqliteD1 } from './d1-sqlite';

function setup(roles: string[], answer: { status: number; body: object } = { status: 200, body: { success: true, result: { url: 'https://media.test/signed' } } }) {
  const calls: { url: string; method: string; body: any }[] = [];
  const env = {
    REPORTS_DB: sqliteD1(),
    INTERNAL_API_KEY: 'k',
    VIDEOS: {
      async fetch(url: string, init?: RequestInit) {
        if (url.endsWith('/c1')) return Response.json({ success: true, result: { kind: 'video', subject: 'v1' } });
        if (url.endsWith('/c2')) return Response.json({ success: true, result: { kind: 'picture', subject: '/secret/a.jpg' } });
        calls.push({ url, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : null });
        return Response.json(answer.body, { status: answer.status });
      },
    },
  };
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth' as never, { userId: 'mod-1', roles } as never);
    await next();
  });
  app.route('/api/blur-corrections', router);
  const post = (path: string, json: unknown = {}) => app.request(`/api/blur-corrections${path}`, { method: 'POST', body: JSON.stringify(json), headers: { 'content-type': 'application/json' } }, env as never);
  const get = (path: string) => app.request(`/api/blur-corrections${path}`, undefined, env as never);
  const audit = async () => ((await env.REPORTS_DB.prepare('SELECT action, actor_id, target_type, target_id, metadata FROM admin_audit_log').all<any>()).results ?? []).map((r: any) => ({ ...r }));
  return { env, get, post, calls, audit };
}

describe('/api/blur-corrections', () => {
  it('is closed to everybody who does not review', async () => {
    for (const roles of [[], ['user'], ['support']]) {
      const { get, post, calls } = setup(roles);
      for (const res of [await get(''), await get('/c1'), await post(''), await post('/c1/look'), await post('/c1/decision'), await post('/c1/undo')]) assert.equal(res.status, 403);
      assert.equal(calls.length, 0);
    }
  });
  it('a look and a decision are audited, and who acts is the signed-in person, whatever the body says', async () => {
    const { post, calls, audit } = setup(['moderator']);
    const look = await post('/c1/look', { actorId: 'someone' });
    assert.equal(look.headers.get('cache-control'), 'no-store');
    await post('/c1/decision', { decision: 'show', version: 2, actorId: 'someone' });
    await post('/c1/undo', { version: 3, actorId: 'someone' });
    assert.deepEqual(calls.map((c) => c.body.actorId), ['mod-1', 'mod-1', 'mod-1']);
    assert.deepEqual(await audit(), ['looked', 'decided', 'undone'].map((what) => ({ action: `blur_correction_${what}`, actor_id: 'mod-1', target_type: 'blur_correction', target_id: 'c1', metadata: JSON.stringify({ kind: 'video', videoId: 'v1', ...(what === 'decided' ? { decision: 'show' } : {}) }) })));
  });
  it('without the audit row the clear picture is not given out', async () => {
    const { env, post, calls } = setup(['moderator']);
    env.REPORTS_DB.prepare = (() => { throw new Error('away'); }) as never;
    const res = await post('/c1/look');
    assert.equal(res.status, 500);
    assert.ok(!(await res.text()).includes('signed'));
    assert.equal((await post('/c1/decision', { decision: 'show', version: 1 })).status, 500);
    assert.equal(calls.length, 0, 'and nothing is decided');
  });
  it('a refusal is passed on with its reason and leaves no audit row', async () => {
    const { post, audit } = setup(['moderator'], { status: 403, body: { success: false, code: 'forbidden', reason: 'own' } });
    const res = await post('/c1/decision', { decision: 'show', version: 1 });
    assert.deepEqual([res.status, ((await res.json()) as any).reason], [403, 'own']);
    assert.deepEqual(await audit(), []);
  });
  it('a picture is named by a hash, and an answer that never came leaves the row, marked', async () => {
    const { post, audit } = setup(['moderator'], { status: 500, body: { success: false } });
    assert.equal((await post('/c2/decision', { decision: 'show', version: 1 })).status, 500);
    const [row] = await audit();
    assert.match(row.metadata, /"pictureHash":"[0-9a-f]{64}".*"unconfirmed":true/);
    assert.ok(!row.metadata.includes('secret'));
  });
  it('a check tried again is audited for its video or picture, and not when nothing was tried', async () => {
    const again = { kind: 'video', subject: 'v1', actorId: 'someone' };
    const tried = setup(['moderator'], { status: 200, body: { success: true, result: { now: 'waiting' } } });
    assert.deepEqual(((await (await tried.post('/again', again)).json()) as any).result, { now: 'waiting' });
    await tried.post('/again', { kind: 'picture', subject: '/secret/a.jpg' });
    assert.deepEqual(tried.calls.map((c) => [new URL(c.url).pathname, c.body.subject, c.body.actorId]), [['/internal/blur-corrections/again', 'v1', 'mod-1'], ['/internal/blur-corrections/again', '/secret/a.jpg', 'mod-1']]);
    const [video, picture] = await tried.audit();
    assert.deepEqual([video.action, video.target_type, video.target_id, video.metadata], ['blur_check_again', 'video', 'v1', JSON.stringify({ kind: 'video', videoId: 'v1' })]);
    assert.match(picture.target_id, /^[0-9a-f]{64}$/);
    assert.ok(!JSON.stringify(picture).includes('secret'));
    for (const now of ['long', 'nothing']) {
      const not = setup(['moderator'], { status: 200, body: { success: true, result: { now } } });
      assert.deepEqual(((await (await not.post('/again', again)).json()) as any).result, { now });
      assert.deepEqual(await not.audit(), [], now);
    }
    for (const body of [{}, { kind: 'video' }, { kind: 'person', subject: 'x' }, { kind: 'picture', subject: 5 }]) assert.equal((await tried.post('/again', body)).status, 400);
    assert.equal(tried.calls.length, 2);
  });
  it('the numbers and the lists are asked for as they are, and only by reviewers', async () => {
    const { get, calls } = setup(['moderator']);
    await get('/overview');
    await get('/files?list=failed&limit=10&cursor=0~5~v1&other=1');
    assert.deepEqual(calls.map((c) => { const u = new URL(c.url); return u.pathname + u.search; }), ['/internal/blur-corrections/overview', '/internal/blur-corrections/files?list=failed&limit=10&cursor=0%7E5%7Ev1']);
    const nobody = setup(['user']);
    for (const res of [await nobody.get('/overview'), await nobody.get('/files?list=failed'), await nobody.post('/again', { kind: 'video', subject: 'v1' })]) assert.equal(res.status, 403);
    assert.equal(nobody.calls.length, 0);
  });
  it('an id that is none goes nowhere', async () => {
    const { get, post, calls } = setup(['moderator']);
    assert.equal((await get('/a%2Fb')).status, 400);
    assert.equal((await post('/a%2F..%2Fb/look')).status, 400);
    assert.equal(calls.length, 0);
  });
});
