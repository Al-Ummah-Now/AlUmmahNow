/** /api/blur-corrections: for reviewers only; who looked and who decided is in the audit log before the answer. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import router from '../src/routers/blurCorrections.router';
import { adminMiddleware } from '../src/middleware/auth';
import { registerStepUpRoutes } from '../src/middleware/step-up-routes';
import { sqliteD1 } from './d1-sqlite';

function setup(roles: string[], answer: { status: number; body: object } = { status: 200, body: { success: true, result: { url: 'https://media.test/signed' } } }) {
  const calls: { url: string; method: string; body: any }[] = [];
  const env = {
    REPORTS_DB: sqliteD1(),
    INTERNAL_API_KEY: 'k',
    VIDEOS: {
      async fetch(url: string, init?: RequestInit) {
        const { pathname, searchParams: of } = new URL(url);
        if (pathname.endsWith('/about')) {
          const [kind, subject] = of.get('id') === 'c2' ? ['picture', '/secret/a.jpg'] : of.get('id') ? ['video', 'v1'] : [of.get('kind'), of.get('subject')!];
          return Response.json({ success: true, result: { kind, subject, about: kind === 'video' ? [`video:${subject}`] : ['post_image:ch1'] } });
        }
        if (url.endsWith('/c1')) return Response.json({ success: true, result: { kind: 'video', subject: 'v1', log: [{ action: 'keep', actorId: 'mod-2', at: 1 }, { action: 'looked', actorId: 'gone', at: 2 }] } });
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

describe('reviewers, through the middleware of every admin route', () => {
  const PAGE: [string, string][] = [['GET', ''], ['GET', '/overview'], ['GET', '/files'], ['GET', '/c1'], ['POST', ''], ['POST', '/again'], ['POST', '/c1/look'], ['POST', '/c1/decision'], ['POST', '/c1/undo']];
  const OTHER: [string, string][] = [
    ['GET', '/api/content/videos/v1'], ['GET', '/api/content'], ['GET', '/api/users'], ['POST', '/api/names'], ['GET', '/api/audit'], ['GET', '/api/blur-correctionsx'], ['GET', '/api/blur-women/c1'],
    ['DELETE', '/api/blur-corrections/c1'], ['PUT', '/api/blur-corrections/c1'], ['GET', '/api/blur-corrections/c1/look'], ['POST', '/api/blur-corrections/c1'], ['POST', '/api/blur-corrections/notices/retry'], ['POST', '/api/blur-corrections/c1/look/more'], ['GET', '/api/blur-corrections/'], ['POST', '/api/blur-corrections/a.b/look'],
  ];
  const world = (roles: string[]) => {
    const { env } = setup(roles);
    const app = new Hono();
    app.use('*', async (c, next) => { c.set('auth' as never, { userId: 'rev-1', roles, payload: {} } as never); await next(); });
    app.use('/api/*', adminMiddleware as never);
    app.route('/api/blur-corrections', router);
    app.all('*', (c) => c.text('reached'));
    return async (method: string, path: string) => (await app.request(path, { method, ...(method === 'GET' ? {} : { body: JSON.stringify({ kind: 'video', subject: 'v1' }), headers: { 'content-type': 'application/json' } }) }, env as never)).status;
  };
  for (const role of ['content_reviewer', 'senior_reviewer']) it(`${role}: everything the page asks for, and no other route`, async () => {
    const ask = world([role]);
    for (const [method, path] of PAGE) assert.equal(await ask(method, `/api/blur-corrections${path}`), 200, `${method} ${path}`);
    for (const [method, path] of OTHER) assert.equal(await ask(method, path), 403, `${method} ${path}`);
  });
  it('a role that does not review gets none of them, and a moderator what they had', async () => {
    for (const [method, path] of PAGE) for (const roles of [['user'], ['support'], []]) assert.equal(await world(roles)(method, `/api/blur-corrections${path}`), 403);
    for (const path of ['/api/me', '/api/review/queue']) assert.deepEqual([await world(['user'])('GET', path), await world(['content_reviewer'])('GET', path)], [403, 200], path);
    assert.deepEqual([await world(['moderator'])('GET', '/api/content/videos/v1'), await world(['moderator'])('GET', '/api/blur-corrections/c1')], [200, 200]);
  });
});

describe('what only a senior reviewer may open in the review queue', () => {
  const NOW = new Date().toISOString();
  const world = () => {
    const { env, calls, audit } = setup([]);
    const insert = (table: string, row: Record<string, unknown>) => env.REPORTS_DB.prepare(`INSERT INTO ${table} (${Object.keys(row).join()}) VALUES (${Object.keys(row).map(() => '?').join()})`).bind(...Object.values(row)).run();
    const review = (id: string, type: string, subject: string, more: Record<string, unknown> = {}) => insert('content_reviews', { id, subject_type: type, subject_id: subject, status: 'in_review', mode: 'enforce', created_at: NOW, updated_at: NOW, ...more });
    const finding = (of: string, category: string) => insert('content_review_findings', { id: `f-${of}`, review_id: of, source: 'frame', category, score: 0.9, model: 'm', created_at: NOW });
    const app = new Hono();
    app.use('*', async (c, next) => {
      const [role, age] = [c.req.header('x-role')!, Number(c.req.header('x-age'))];
      c.set('auth' as never, { userId: 'rev-1', roles: [role], payload: { auth_time: Math.floor(Date.now() / 1000) - age, amr: ['pop'] } } as never);
      await next();
    });
    app.use('/api/*', adminMiddleware as never);
    registerStepUpRoutes(app as never);
    app.route('/api/blur-corrections', router);
    /** An hour after the sign-in, or a minute */
    const as = (role: string, fresh = false) => async (method: string, path: string, body: object = {}) => {
      const res = await app.request(`/api/blur-corrections${path}`, { method, headers: { 'content-type': 'application/json', 'x-role': role, 'x-age': fresh ? '60' : '3600' }, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }) }, env as never);
      return { status: res.status, body: (await res.json()) as any };
    };
    return { env, calls, audit, review, finding, as };
  };
  const FILE: [string, string, object?][] = [['GET', '/c1'], ['POST', '/c1/look'], ['POST', '/c1/decision', { decision: 'show', version: 1 }], ['POST', '/c1/undo', { version: 1 }], ['POST', '', { kind: 'video', subject: 'v1' }], ['POST', '/again', { kind: 'video', subject: 'v1' }]];

  it('an escalated video is refused to a content reviewer, a moderator and an admin, in every way in, and nothing is asked for or written down', async () => {
    const { as, review, calls, audit } = world();
    await review('r1', 'video', 'v1', { escalate: 1 });
    for (const role of ['content_reviewer', 'moderator', 'admin']) for (const [method, path, body] of FILE) {
      const got = await as(role, true)(method, path, body);
      assert.deepEqual([got.status, got.body.code, got.body.reason], [403, 'senior_only', 'senior_only'], `${role} ${method} ${path}`);
    }
    assert.deepEqual([calls, await audit()], [[], []]);
    for (const role of ['senior_reviewer', 'super_admin']) for (const [method, path, body] of FILE) assert.equal((await as(role, true)(method, path, body)).status, 200, `${role} ${method} ${path}`);
  });
  it('so is one whose review is an appeal of an escalated one, or about its sound, and not another video', async () => {
    for (const rows of [[['a', 'video', 'v9', { escalate: 1 }], ['b', 'video', 'v1', { appeal_of: 'a', status: 'appealed' }]], [['a', 'audio_track', 'v1:ar', { escalate: 1 }]], [['a', 'video', 'v1', { escalate: 1 }], ['b', 'video', 'v1', { status: 'approved' }]]] as [string, string, string, object][][]) {
      const { as, review } = world();
      for (const [id, type, subject, more] of rows) await review(id, type, subject, more as never);
      assert.equal((await as('moderator')('GET', '/c1')).status, 403);
      assert.equal((await as('moderator')('POST', '', { kind: 'video', subject: 'other' })).status, 200);
    }
    const { as, review } = world();
    await review('r1', 'video', 'v1');
    assert.equal((await as('content_reviewer')('GET', '/c1')).status, 200, 'one that is not escalated');
  });
  it('a picture goes with the reviews of what it is part of', async () => {
    const { as, review } = world();
    await review('r1', 'post', 'ch2/p1', { escalate: 1 });
    assert.equal((await as('moderator')('POST', '/c2/look')).status, 200);
    await review('r2', 'post', 'ch1/p1', { escalate: 1 });
    assert.deepEqual([(await as('moderator')('POST', '/c2/look')).status, (await as('senior_reviewer')('POST', '/c2/look')).status], [403, 200]);
  });
  it('the lists and numbers are asked for without them, and with everything for who may open them', async () => {
    const { as, review, calls } = world();
    await review('r1', 'video', 'v1', { escalate: 1 });
    await review('r2', 'video', 'v2');
    for (const [id, type, subject] of [['r3', 'livestream', 'l1'], ['r4', 'audio_track', 'v3:ar'], ['r5', 'post', 'ch1/p1'], ['r6', 'avatar', 'ch2'], ['r7', 'banner', 'ch3'], ['r8', 'channel_design', 'ch4'], ['r9', 'profile_picture', 'u1'], ['r10', 'profile_banner', 'u2'], ['r11', 'comment', 'c9']]) await review(id!, type!, subject!, { escalate: 1 });
    const closed = ['channel_avatar:ch2', 'channel_cover:ch3', 'channel_cover:ch4', 'post_image:ch1', 'profile_avatar:u1', 'profile_cover:u2', 'video:l1', 'video:v1', 'video:v3'];
    for (const role of ['content_reviewer', 'moderator', 'senior_reviewer', 'super_admin']) for (const path of ['', '/files?list=failed', '/overview']) {
      calls.length = 0;
      assert.equal((await as(role)('GET', path)).status, 200);
      assert.deepEqual(calls.map((c) => [c.method, c.body.without.sort()]), [['POST', role === 'content_reviewer' || role === 'moderator' ? closed : []]], `${role} ${path}`);
    }
  });
  it('where a minor is flagged, the clear version asks for a fresh sign-in, as the review queue does', async () => {
    const { as, review, finding, calls, audit } = world();
    await review('r1', 'video', 'v1');
    await finding('r1', 'nudity');
    assert.equal((await as('moderator')('POST', '/c1/look')).status, 200);
    await review('r2', 'video', 'v1');
    await finding('r2', 'minor_present');
    calls.length = 0;
    const before = (await audit()).length;
    for (const role of ['content_reviewer', 'senior_reviewer', 'moderator']) {
      const stale = await as(role)('POST', '/c1/look');
      assert.deepEqual([stale.status, stale.body.code], [401, 'step_up_required'], role);
      assert.equal((await as(role)('GET', '/c1')).status, 200, 'the blurred one does not ask');
    }
    assert.deepEqual([calls.filter((c) => c.url.endsWith('/look')).length, (await audit()).length], [0, before]);
    for (const role of ['content_reviewer', 'senior_reviewer', 'moderator']) assert.equal((await as(role, true)('POST', '/c1/look')).status, 200, role);
    await review('r3', 'video', 'v1', { escalate: 1 });
    assert.deepEqual([(await as('moderator')('POST', '/c1/look')).status, (await as('senior_reviewer')('POST', '/c1/look')).status], [403, 401], 'no sign-in for what stays closed');
  });
  it('reviews that can not be read close everything, and ask for the sign-in', async () => {
    const { as, env, calls } = world();
    env.REPORTS_DB.prepare = (() => { throw new Error('away'); }) as never;
    for (const [method, path, body] of FILE) assert.equal((await as('content_reviewer', true)(method, path, body)).status, 500, `${method} ${path}`);
    for (const path of ['', '/files?list=failed', '/overview']) assert.equal((await as('content_reviewer')('GET', path)).status, 500, path);
    assert.equal((await as('content_reviewer')('POST', '/c1/look')).status, 401);
    assert.equal(calls.length, 0);
  });
  it('a case that is not there is that, without a sign-in', async () => {
    const { as, env } = world();
    env.VIDEOS.fetch = async () => Response.json({ success: false, reason: 'not_found' }, { status: 404 });
    assert.equal((await as('moderator')('POST', '/c1/look')).status, 404);
  });
});

describe('/api/blur-corrections', () => {
  it('a case names who looked and decided, for who may not ask for names', async () => {
    const { env, get } = setup(['content_reviewer']);
    const fetch = env.VIDEOS.fetch;
    env.VIDEOS.fetch = async (url: string, init?: RequestInit) => {
      if (!url.endsWith('/internal/admin/lookup')) return fetch(url, init);
      const person = { found: true, isBanned: false, userName: null, displayName: null };
      return Response.json({ success: true, result: { items: [], users: [{ ...person, id: 'mod-2', displayName: 'Amina', email: 'amina@example.test' }, { ...person, id: 'gone', email: 'only@example.test' }] } });
    };
    const text = await (await get('/c1')).text();
    assert.deepEqual(JSON.parse(text).result.log.map((l: any) => [l.actorId, l.actorName]), [['mod-2', 'Amina'], ['gone', null]]);
    assert.ok(!text.includes('@'), 'no address, also of who has no name');
  });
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
    assert.deepEqual(calls.map((c) => [c.method, c.body]), [['POST', { without: [] }], ['POST', { without: [] }]]);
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
