import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import {
  decodeJwtPayload,
  isStaffRole,
  passkeyClaimsFromPayload,
  passkeyGate,
  passkeySetupUrl,
  signedInWithPasskey,
  stepUpVerdict,
} from '@al-ummah/shared-types';
import { passkeyMiddleware, stepUp, setupUrlFor } from '../src/middleware/passkeys';
import { registerStepUpRoutes, STEP_UP_ROUTES } from '../src/middleware/step-up-routes';
import reviewRouter from '../src/routers/review.router';
import { sqliteD1 } from './d1-sqlite';
import { MemoryR2 } from './r2-fake';

const NOW = 1_800_000_000;
const staff = { roles: ['Admin'] };

describe('staff passkey rule (shared-types staff-passkeys)', () => {
  it('reads every staff role spelling, and nothing else, as staff', () => {
    for (const role of ['Super Admin', 'Admin', 'Moderator', 'Writer', 'Content Reviewer', 'Senior Reviewer', 'super_admin']) {
      assert.equal(isStaffRole([role]), true, role);
    }
    assert.equal(isStaffRole(['Scholar', 'Member']), false);
    assert.equal(isStaffRole(undefined), false);
  });

  it('a missing or malformed amr is no passkey', () => {
    assert.equal(signedInWithPasskey(undefined), false);
    assert.equal(signedInWithPasskey('passkey'), false);
    assert.equal(signedInWithPasskey(['pwd']), false);
    assert.equal(signedInWithPasskey(['passkey']), true);
  });

  it('no deadline: ok (enforcement off)', () => {
    assert.deepEqual(passkeyGate({ ...staff, amr: ['pwd'] }, NOW), { state: 'ok' });
  });

  it('deadline in the future without a passkey: grace', () => {
    assert.deepEqual(passkeyGate({ ...staff, amr: ['pwd'], passkeyDeadline: NOW + 60 }, NOW), { state: 'grace', deadline: NOW + 60 });
  });

  it('deadline reached or past without a passkey: blocked, also with amr missing', () => {
    assert.deepEqual(passkeyGate({ ...staff, amr: ['pwd'], passkeyDeadline: NOW }, NOW), { state: 'blocked', deadline: NOW });
    assert.deepEqual(passkeyGate({ ...staff, passkeyDeadline: NOW - 1 }, NOW), { state: 'blocked', deadline: NOW - 1 });
  });

  it('a passkey sign-in passes after the deadline', () => {
    assert.deepEqual(passkeyGate({ ...staff, amr: ['passkey'], passkeyDeadline: NOW - 100 }, NOW), { state: 'ok' });
  });

  it('non-staff are never affected', () => {
    assert.deepEqual(passkeyGate({ roles: ['Scholar'], amr: ['pwd'], passkeyDeadline: NOW - 100 }, NOW), { state: 'ok' });
  });

  it('step-up: fresh passes, stale or missing auth_time does not', () => {
    assert.deepEqual(stepUpVerdict({ ...staff, authTime: NOW - 899 }, NOW), { ok: true });
    assert.deepEqual(stepUpVerdict({ ...staff, authTime: NOW - 900 }, NOW), { ok: false, reason: 'stale' });
    assert.deepEqual(stepUpVerdict({ ...staff }, NOW), { ok: false, reason: 'stale' });
  });

  it('step-up: fresh but no passkey while the rule applies (grace) asks for a passkey', () => {
    assert.deepEqual(stepUpVerdict({ ...staff, amr: ['pwd'], authTime: NOW - 10, passkeyDeadline: NOW + 3600 }, NOW), { ok: false, reason: 'passkey' });
    assert.deepEqual(stepUpVerdict({ ...staff, amr: ['passkey'], authTime: NOW - 10, passkeyDeadline: NOW + 3600 }, NOW), { ok: true });
  });

  it('reads the claims from a token payload', () => {
    const payload = { amr: ['pwd', 1], auth_time: NOW, properties: { roles: ['Admin'], passkey_deadline: NOW + 5 } };
    const token = `x.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`;
    assert.deepEqual(passkeyClaimsFromPayload(decodeJwtPayload(token)), { roles: ['Admin'], amr: ['pwd'], authTime: NOW, passkeyDeadline: NOW + 5 });
    assert.equal(decodeJwtPayload('nope'), null);
    assert.deepEqual(passkeyClaimsFromPayload(null), {});
  });

  it('builds the setup link back to the app', () => {
    assert.equal(
      passkeySetupUrl('https://auth.qa.alummahnow.net', 'https://admin.qa.alummahnow.net'),
      'https://auth.qa.alummahnow.net/passkeys/setup?return_to=https%3A%2F%2Fadmin.qa.alummahnow.net',
    );
    assert.equal(setupUrlFor({}), undefined);
  });
});

/** App with the auth context taken from test headers, then the passkey middleware and the step-up routes. */
function makeApp() {
  const app = new Hono();
  app.use('/api/*', async (c, next) => {
    const h = (name: string) => c.req.header(name);
    c.set('auth' as never, {
      userId: 'usr_1',
      roles: (h('x-roles') ?? 'Admin').split(','),
      payload: {
        amr: h('x-amr') ? h('x-amr')!.split(',') : undefined,
        auth_time: h('x-auth-time') ? Number(h('x-auth-time')) : undefined,
        passkey_deadline: h('x-deadline') ? Number(h('x-deadline')) : undefined,
      },
    } as never);
    await next();
  });
  app.use('/api/*', passkeyMiddleware);
  registerStepUpRoutes(app);
  app.get('/api/reports', (c) => c.json({ success: true }));
  app.post('/api/trash/:kind/:id/purge', (c) => c.json({ success: true }));
  app.post('/api/moderation/reports/:reportId/action', async (c) => c.json({ success: true, action: (await c.req.json()).action }));
  return app;
}

const env = { Issuer: 'https://auth.qa.alummahnow.net', ADMIN_WEB_URL: 'https://admin.qa.alummahnow.net' };
const now = () => Math.floor(Date.now() / 1000);

describe('passkeyMiddleware', () => {
  it('passes when enforcement is off (no deadline)', async () => {
    const res = await makeApp().request('/api/reports', { headers: { 'x-amr': 'pwd' } }, env);
    assert.equal(res.status, 200);
  });

  it('passes during the grace period', async () => {
    const res = await makeApp().request('/api/reports', { headers: { 'x-amr': 'pwd', 'x-deadline': String(now() + 3600) } }, env);
    assert.equal(res.status, 200);
  });

  it('answers 403 passkey_required with the setup link after the deadline', async () => {
    const res = await makeApp().request('/api/reports', { headers: { 'x-amr': 'pwd', 'x-deadline': String(now() - 1) } }, env);
    assert.equal(res.status, 403);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.error, 'passkey_required');
    assert.equal(body.setup_url, 'https://auth.qa.alummahnow.net/passkeys/setup?return_to=https%3A%2F%2Fadmin.qa.alummahnow.net');
  });

  it('passes a passkey sign-in after the deadline', async () => {
    const res = await makeApp().request('/api/reports', { headers: { 'x-amr': 'passkey', 'x-deadline': String(now() - 1) } }, env);
    assert.equal(res.status, 200);
  });
});

describe('step-up routes', () => {
  it('answers 401 step_up_required with max_age 900 for a stale sign-in', async () => {
    const res = await makeApp().request('/api/trash/theme/t1/purge', { method: 'POST', headers: { 'x-auth-time': String(now() - 3600) } }, env);
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { success: false, error: 'step_up_required', code: 'step_up_required', max_age: 900 });
  });

  it('runs the action for a fresh sign-in', async () => {
    const res = await makeApp().request('/api/trash/theme/t1/purge', { method: 'POST', headers: { 'x-auth-time': String(now() - 60) } }, env);
    assert.equal(res.status, 200);
  });

  it('asks for a passkey (403, reason step_up) for a fresh password sign-in during the grace period', async () => {
    const res = await makeApp().request('/api/trash/theme/t1/purge', {
      method: 'POST',
      headers: { 'x-auth-time': String(now() - 60), 'x-amr': 'pwd', 'x-deadline': String(now() + 3600) },
    }, env);
    assert.equal(res.status, 403);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.error, 'passkey_required');
    assert.equal(body.reason, 'step_up');
  });

  it('a report action steps up only when it bans, and the handler still reads the body', async () => {
    const stale = { 'x-auth-time': String(now() - 3600), 'content-type': 'application/json' };
    const app = makeApp();
    const ban = await app.request('/api/moderation/reports/r1/action', { method: 'POST', headers: stale, body: JSON.stringify({ action: 'banned' }) }, env);
    assert.equal(ban.status, 401);
    const dismiss = await app.request('/api/moderation/reports/r1/action', { method: 'POST', headers: stale, body: JSON.stringify({ action: 'dismissed' }) }, env);
    assert.equal(dismiss.status, 200);
    assert.equal(((await dismiss.json()) as { action: string }).action, 'dismissed');
  });

  it('"banned" for an item needs a fresh sign-in like "banned" for one report; its other outcomes do not', async () => {
    const app = makeApp();
    app.post('/api/moderation/queue/items/:entityType/:entityId/action', async (c) => c.json(await c.req.json()));
    const act = (action: string, age: number) => app.request('/api/moderation/queue/items/video/v1/action', { method: 'POST', headers: { 'content-type': 'application/json', 'x-auth-time': String(now() - age) }, body: JSON.stringify({ action }) }, env);
    const stale = await act('banned', 3600);
    assert.deepEqual([stale.status, ((await stale.json()) as { error: string }).error], [401, 'step_up_required']);
    assert.equal((await act('banned', 60)).status, 200);
    for (const action of ['dismissed', 'removed', 'deleted', 'warning']) assert.equal((await act(action, 3600)).status, 200, action);
  });

  it('reads are never stepped up', async () => {
    const res = await makeApp().request('/api/reports', { headers: { 'x-auth-time': String(now() - 3600) } }, env);
    assert.equal(res.status, 200);
  });

  it('covers the high-risk actions of the spec that admin-api has', () => {
    const paths = STEP_UP_ROUTES.map((r) => `${r.method} ${r.path}`);
    for (const p of [
      'POST /api/auth-requests',
      'POST /api/moderation/queue/items/:entityType/:entityId/action',
      'POST /api/content/users/:id/ban',
      'POST /api/content/users/:id/unban',
      'POST /api/content/users/:id/delete-data',
      'POST /api/content/deletions/:kind/:id/purge',
      'POST /api/trash/:kind/:id/purge',
      'POST /api/status/incidents/:id/purge',
      'POST /api/status/webhooks/:id/purge',
      'POST /api/invites/:id/purge',
      'POST /api/review/:id/reveal',
      'POST /api/review/:id/decision',
      'POST /api/review/kids/:id/decision',
      'PUT /api/content/captions/deepl-key',
      'DELETE /api/content/captions/deepl-key',
      'PUT /api/site-settings/mobile-apps/play-integrity-key',
      'DELETE /api/site-settings/mobile-apps/play-integrity-key',
    ]) assert.ok(paths.includes(p), p);
  });

  it('stepUp() without a predicate always checks', async () => {
    const app = new Hono();
    app.use('*', async (c, next) => { c.set('auth' as never, { roles: ['Admin'], payload: {} } as never); await next(); });
    app.post('/x', stepUp(), (c) => c.text('ran'));
    assert.equal((await app.request('/x', { method: 'POST' })).status, 401);
  });
});

/**
 * The review router behind the passkey middleware and the step-up routes, on the real reports schema
 * (node:sqlite) with a fake api-videos: r_minor has a minor_present finding, r_esc is escalated,
 * r_plain neither.
 */
function reviewApp() {
  const db = sqliteD1();
  const stamp = new Date().toISOString();
  const insert = (id: string, escalate = 0) =>
    db.prepare("INSERT INTO content_reviews (id, subject_type, subject_id, channel_id, owner_id, status, mode, timing, created_at, updated_at, sla_due_at, nsfw, escalate) VALUES (?, 'video', 'v1', 'ch1', 'u1', 'in_review', 'enforce', 'pre', ?, ?, ?, 1, ?)").bind(id, stamp, stamp, stamp, escalate).run();
  insert('r_plain');
  insert('r_minor');
  insert('r_esc', 1);
  db.prepare("INSERT INTO content_review_findings (id, review_id, source, category, score, model, created_at) VALUES ('f1', 'r_minor', 'frame', 'minor_present', 0.9, 'm', ?)").bind(stamp).run();
  db.prepare("INSERT INTO content_review_findings (id, review_id, source, category, score, model, created_at) VALUES ('f2', 'r_plain', 'frame', 'sexual', 0.9, 'm', ?)").bind(stamp).run();
  const videos = new MemoryR2();
  videos.set('v1', { id: 'v1', title: 'Talk', userId: 'u1', channelId: 'ch1', review: { status: 'in_review' } });
  const reviewEnv = {
    ...env,
    REPORTS_DB: db,
    global_settings: new MemoryR2(),
    videos,
    VIDEOS: { fetch: async () => new Response('{"success":true}') },
    INTERNAL_API_KEY: 'k',
  };
  const app = makeApp();
  app.route('/api/review', reviewRouter as never);
  const call = async (path: string, body: unknown, opts: { fresh?: boolean; roles?: string; raw?: string; headers?: Record<string, string> } = {}) => {
    const res = await app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-roles': opts.roles ?? 'senior_reviewer', 'x-auth-time': String(now() - (opts.fresh ? 60 : 3600)), ...opts.headers },
      body: opts.raw ?? JSON.stringify(body),
    }, reviewEnv);
    return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, any> | null };
  };
  return { db, call };
}

describe('step-up on the video review (AUN-VIDEO-REVIEW)', () => {
  it('revealing an item with a minor flagged needs a fresh sign-in', async () => {
    const t = reviewApp();
    const stale = await t.call('/api/review/r_minor/reveal', { target: 'player' });
    assert.equal(stale.status, 401);
    assert.equal(stale.body?.error, 'step_up_required');
    const fresh = await t.call('/api/review/r_minor/reveal', { target: 'player' }, { fresh: true });
    assert.equal(fresh.status, 200);
    assert.equal(fresh.body?.result.recorded, true);
  });

  it('a fresh password sign-in in the grace period gets passkey_required on a minor reveal', async () => {
    const t = reviewApp();
    const res = await t.call('/api/review/r_minor/reveal', { target: 'player' }, { fresh: true, headers: { 'x-amr': 'pwd', 'x-deadline': String(now() + 3600) } });
    assert.equal(res.status, 403);
    assert.equal(res.body?.error, 'passkey_required');
    assert.equal(res.body?.reason, 'step_up');
  });

  it('revealing an item without a minor flagged is not stepped up', async () => {
    const t = reviewApp();
    assert.equal((await t.call('/api/review/r_plain/reveal', { target: 'player' })).status, 200);
    assert.equal((await t.call('/api/review/r_esc/reveal', { target: 'player' })).status, 200);
  });

  it('a reveal the caller may not make answers as the handler does, not with a step-up', async () => {
    const t = reviewApp();
    // Missing review: 404, not a step-up that would tell it apart from a minor item
    assert.equal((await t.call('/api/review/nope/reveal', { target: 'player' })).status, 404);
    // A content reviewer on an escalated item: the handler's 403 senior_only
    const plain = await t.call('/api/review/r_esc/reveal', { target: 'player' }, { roles: 'content_reviewer' });
    assert.equal(plain.status, 403);
    assert.equal(plain.body?.code, 'senior_only');
    // A body that is not JSON does not break the check
    assert.equal((await t.call('/api/review/r_minor/reveal', null, { raw: '{oops' })).status, 401);
    assert.equal((await t.call('/api/review/r_plain/reveal', null, { raw: '{oops' })).status, 200);
  });

  it('approving an escalated item needs a fresh sign-in', async () => {
    const t = reviewApp();
    const stale = await t.call('/api/review/r_esc/decision', { decision: 'approve' });
    assert.equal(stale.status, 401);
    assert.equal(stale.body?.error, 'step_up_required');
    const fresh = await t.call('/api/review/r_esc/decision', { decision: 'approve' }, { fresh: true });
    assert.equal(fresh.status, 200);
    assert.equal(fresh.body?.result.review.status, 'approved');
  });

  it('approving a non-escalated item, and reject, escalate and undo, are not stepped up', async () => {
    const t = reviewApp();
    assert.equal((await t.call('/api/review/r_plain/decision', { decision: 'approve' })).status, 200);
    assert.equal((await t.call('/api/review/r_minor/decision', { decision: 'approve' })).status, 200);
    const escalate = await t.call('/api/review/r_esc/decision', { decision: 'escalate' });
    assert.equal(escalate.status, 200);
    const undo = await t.call('/api/review/r_esc/decision', { decision: 'undo' });
    assert.equal(undo.status, 409);
    assert.equal(undo.body?.code, 'nothing_to_undo');
    const reject = await t.call('/api/review/r_esc/decision', { decision: 'reject', reasonCode: 'sexual' });
    assert.ok(reject.status !== 401 && reject.status !== 403, `reject answered ${reject.status}`);
    // Not JSON: the handler's 400, no step-up
    assert.equal((await t.call('/api/review/r_esc/decision', null, { raw: 'nope' })).status, 400);
  });

  it('an approve the caller may not make answers as the handler does, not with a step-up', async () => {
    const t = reviewApp();
    assert.equal((await t.call('/api/review/nope/decision', { decision: 'approve' })).status, 404);
    const plain = await t.call('/api/review/r_esc/decision', { decision: 'approve' }, { roles: 'content_reviewer' });
    assert.equal(plain.status, 403);
    assert.equal(plain.body?.code, 'senior_only');
  });
});

describe('stepUpMaxAge', () => {
  it('is 900 s everywhere unless the local stack asks for longer, never on production or stage', async () => {
    const { stepUpMaxAge } = await import('../src/middleware/passkeys');
    assert.equal(stepUpMaxAge(undefined), 900);
    assert.equal(stepUpMaxAge({ ENVIRONMENT: 'qa' }), 900);
    assert.equal(stepUpMaxAge({ ENVIRONMENT: 'qa', STEP_UP_MAX_AGE_S: '86400' }), 86400);
    assert.equal(stepUpMaxAge({ ENVIRONMENT: 'qa', STEP_UP_MAX_AGE_S: '60' }), 900);
    assert.equal(stepUpMaxAge({ ENVIRONMENT: 'production', STEP_UP_MAX_AGE_S: '86400' }), 900);
    assert.equal(stepUpMaxAge({ ENVIRONMENT: 'stage', STEP_UP_MAX_AGE_S: '86400' }), 900);
  });
});
