/**
 * /api/review/kids: the list with its counts, one video, and what a person may do about it. Real schemas
 * (SEARCH_DB from api-videos, REPORTS_DB from this app; node:sqlite), an in-memory videos bucket with etags.
 */
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { MessageType, captionJobNeedsActionKey, finishKidsRun, getKidsCheck, kidsCheckNeedsActionKey, resetVideoCategories, startKidsRun, syncSearchDocument, type KidsReason, type SearchDb } from '@al-ummah/shared-types';
import { registerStepUpRoutes } from '../src/middleware/step-up-routes';
import { applyAdminCategory } from '../src/lib/categorySuggestions';
import router, { kidsSuitableNeedsStepUp } from '../src/routers/kidsChecks.router';
import { sqliteD1 } from './d1-sqlite';
import { MemoryR2 } from './r2-fake';

function searchD1() {
  const raw = new DatabaseSync(':memory:');
  const dir = join(process.cwd(), '..', 'api-videos', 'migrations', 'search');
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) raw.exec(readFileSync(join(dir, f), 'utf8'));
  const trace: string[] = [];
  const exec = (sql: string, args: unknown[]) => {
    trace.push(sql);
    const stmt = raw.prepare(sql);
    const params = args.map((a) => (a === undefined ? null : typeof a === 'boolean' ? (a ? 1 : 0) : a)) as never[];
    if (/^\s*(SELECT|WITH)/i.test(sql) || /RETURNING/i.test(sql)) return { results: stmt.all(...params).map((r) => ({ ...r })), success: true, meta: { changes: 0 } };
    return { results: [], success: true, meta: { changes: Number(stmt.run(...params).changes) } };
  };
  const statement = (sql: string, args: unknown[] = []): any => ({
    bind: (...next: unknown[]) => statement(sql, next),
    first: async () => (exec(sql, args).results[0] as unknown) ?? null,
    all: async () => exec(sql, args),
    run: async () => exec(sql, args),
    _exec: () => exec(sql, args),
  });
  return { raw, trace, prepare: (sql: string) => statement(sql), batch: async (list: any[]) => list.map((s) => s._exec()) } as unknown as SearchDb & { raw: DatabaseSync; trace: string[] };
}

const T0 = Date.parse('2026-12-20T12:00:00Z');
const video = (id: string, extra: Record<string, unknown> = {}) => ({ id, title: `Video ${id}`, userId: 'u1', channelId: 'c1', channelName: 'Test channel', isPublic: true, uploadStatus: 'ready', thumbnailUrl: `https://img.test/${id}.jpg`, category: 'islamic_kids', dateCreated: '2026-12-01T00:00:00Z', ...extra });
const VIOLENCE: KidsReason[] = [{ code: 'violence', level: 'clear', source: 'transcript', quote: 'the sword fell', atMs: 61_000 }];

async function setup() {
  const search = searchD1();
  const reports = sqliteD1();
  const videos = new MemoryR2();
  const messages: any[] = [];
  /** Calls to api-videos */
  const internal: Array<[string | undefined, string, string | undefined]> = [];
  /** The pictures api-videos was asked to sign, a list for each call */
  const signed: string[][] = [];
  const VIDEOS = {
    fetch: async (url: string, init?: RequestInit) => {
      if (url.endsWith('/internal/kids-check/thumbnails')) {
        const { items } = JSON.parse(String(init?.body)) as { items: Array<{ id: string; thumbnailUrl: string }> };
        signed.push(items.map((i) => i.id));
        return Response.json({ success: true, result: items.map((i) => ({ ...i, thumbnailUrl: `${i.thumbnailUrl}?token=t` })) });
      }
      internal.push([init?.method, url, (init?.headers as Record<string, string>)['X-API-Key']]);
      return Response.json({ success: true });
    },
  };
  const env = { VIDEOS, INTERNAL_API_KEY: 'k', SEARCH_DB: search, REPORTS_DB: reports, videos, queue: { async send(m: unknown) { messages.push(m); } } };
  const add = async (id: string, extra: Record<string, unknown> = {}) => {
    videos.set(id, video(id, extra));
    await syncSearchDocument(search, 'video', id, video(id, extra), { version: 1 });
  };
  /** What the job writes. */
  const result = async (id: string, state: 'suitable' | 'not_suitable' | 'needs_person', reasons: KidsReason[] = [], at = T0) => {
    const row = (await getKidsCheck(search, id))!;
    assert.ok(await startKidsRun(search, { videoId: id, runId: `run-${id}`, contentKey: row.content_key, version: 1, attempt: 1, log: [{ at, event: 'started' }], now: at }));
    assert.ok(await finishKidsRun(search, { videoId: id, runId: `run-${id}`, contentKey: row.content_key }, { state, reasons, checked: { text: true, picture: true, transcript: true, frames: 0 }, model: 'm', log: [{ at, event: 'done' }], hold: reasons.some((r) => r.code === 'child_safety') }, at));
  };
  /** `signedIn`: seconds since they signed in; given, the step-up check runs in front of the router, as in src/index.ts */
  const as = (roles: string[], signedIn?: number) => {
    const app = new Hono();
    app.use('*', async (c, next) => { c.set('auth' as never, { userId: 'staff-1', roles, payload: signedIn === undefined ? {} : { auth_time: Math.floor(Date.now() / 1000) - signedIn, amr: ['hwk'] } } as never); await next(); });
    if (signedIn !== undefined) registerStepUpRoutes(app);
    app.route('/api/review/kids', router as never);
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await app.request(`/api/review/kids${path.replace(/^\/(?=\?|$)/, '')}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) }, env as never, { waitUntil: () => undefined, passThroughOnException: () => undefined } as never);
      return { status: res.status, json: (await res.json()) as any };
    };
    return { get: (path: string) => call('GET', path), post: (path: string, body?: unknown) => call('POST', path, body ?? {}), put: (path: string, body: unknown) => call('PUT', path, body) };
  };
  const audit = () => (reports.prepare("SELECT action, subject_id, actor_id FROM moderation_actions ORDER BY created_at, rowid").all() as Promise<any>).then((r) => r.results.map((x: any) => [x.action, x.subject_id, x.actor_id]));
  const kids = (id: string) => (search.raw.prepare('SELECT kids FROM search_videos WHERE id = ?').get(id) as { kids: number }).kids;
  return { env, internal, signed, videosApi: VIDEOS as { fetch: (...args: any[]) => Promise<Response> }, search, reports, videos, messages, add, result, as, audit, kids };
}

afterEach(() => resetVideoCategories());

describe('/api/review/kids', () => {
  it('lists each view with counts, oldest first where a person is needed; no bucket reads', async () => {
    const t = await setup();
    for (const id of ['a', 'b', 'c', 'd']) await t.add(id);
    await t.add('other', { category: 'fiqh' });
    await t.result('a', 'suitable');
    await t.result('b', 'not_suitable', VIOLENCE, T0 + 2000);
    await t.result('c', 'needs_person', [{ code: 'no_transcript', level: 'possible' }], T0 + 1000);
    let reads = 0;
    const get = t.videos.get.bind(t.videos);
    t.videos.get = async (key: string) => { reads++; return get(key); };
    const staff = t.as(['moderator']);
    const decide = (await staff.get('/')).json.result;
    assert.deepEqual(decide.items.map((i: any) => i.videoId), ['c', 'b']);
    assert.deepEqual(decide.counts, { decide: 2, waiting: 1, suitable: 1, not_suitable: 1, needs_person: 1, failed: 0, all: 4 });
    assert.equal(decide.items[1].reasons[0].quote, 'the sword fell');
    assert.equal(decide.items[1].title, 'Video b');
    // Reviewers can't open the categories page, so the names come with the list
    assert.deepEqual(decide.categories.find((c: any) => c.value === 'islamic_kids')?.kids, true);
    assert.equal(decide.categories.find((c: any) => c.value === 'fiqh')?.kids, false);
    assert.equal(decide.items[1].log, undefined);
    const paged = (await staff.get('/?view=all&limit=10&offset=3')).json.result;
    assert.deepEqual([paged.items.length, paged.total, paged.limit], [1, 4, 10]);
    assert.equal((await staff.get('/?view=all&category=fiqh')).json.result.total, 0);
    assert.equal((await staff.get('/?view=nope')).status, 400);
    assert.equal(reads, 0);
    for (const sql of t.search.trace.filter((q) => /^SELECT .*kids_checks/s.test(q))) {
      const plan = (t.search.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array((sql.match(/\?/g) ?? []).length).fill(1)) as any[]).map((r) => r.detail as string);
      for (const step of plan) assert.doesNotMatch(step, /^SCAN (k|v|kids_checks|search_videos)\b(?! USING)/, `${sql}\n${plan.join(' | ')}`);
    }
  });

  it('the pictures come signed, in one call for the page; without api-videos the list still opens', async () => {
    const t = await setup();
    for (const id of ['a', 'b', 'c']) await t.add(id);
    await t.add('bare', { thumbnailUrl: undefined });
    await t.result('c', 'needs_person', [{ code: 'child_safety', level: 'possible' }]);
    const staff = t.as(['senior_reviewer']);
    const pictures = async () => Object.fromEntries((await staff.get('/?view=all')).json.result.items.map((i: any) => [i.videoId, i.thumbnailUrl]));
    assert.deepEqual(await pictures(), { a: 'https://img.test/a.jpg?token=t', b: 'https://img.test/b.jpg?token=t', c: null, bare: null });
    assert.deepEqual(t.signed.map((ids) => ids.sort()), [['a', 'b']], 'a held video’s picture is not even asked for');
    assert.equal((await staff.get('/a')).json.result.video.thumbnailUrl, 'https://img.test/a.jpg?token=t');
    assert.equal((await staff.get('/c')).json.result.video.thumbnailUrl, null);
    assert.equal(t.signed.length, 2);
    t.videosApi.fetch = async () => { throw new Error('down'); };
    assert.deepEqual(await pictures(), { a: 'https://img.test/a.jpg', b: 'https://img.test/b.jpg', c: null, bare: null });
  });

  it('a video under a takedown is only for super admins: not listed, its picture not asked for, refused by its id', async () => {
    const t = await setup();
    for (const id of ['a', 'b']) await t.add(id);
    await t.reports.prepare("INSERT INTO csam_cases (id, matched_url, url_key, source, status, detected_at, created_by, created_at, updated_at, item_type, item_id) VALUES ('case-1', 'u', 'k', 'paste', 'contained', 'x', 'a', 'x', 'x', 'video', 'b')").run();
    const key = (await getKidsCheck(t.search, 'b'))!.content_key;
    const staff = t.as(['admin']);
    const all = (await staff.get('/?view=all')).json.result;
    assert.deepEqual([all.items.map((i: any) => i.videoId), all.total, all.counts.all, all.counts.waiting], [['a'], 1, 1, 1]);
    assert.deepEqual(t.signed, [['a']]);
    for (const res of [await staff.get('/b'), await staff.post('/b/decision', { suitable: true, contentKey: key }), await staff.post('/b/move', { category: 'fiqh' }), await staff.post('/b/unmark'), await staff.post('/b/recheck')]) assert.equal(res.status, 403);
    assert.equal((await staff.get('/a')).status, 200);
    assert.equal((await staff.get('/settings')).status, 200);
    const top = t.as(['super_admin']);
    assert.deepEqual((await top.get('/?view=all')).json.result.items.map((i: any) => i.videoId).sort(), ['a', 'b']);
    assert.equal((await top.get('/?view=all')).json.result.counts.all, 2);
    assert.equal((await top.get('/b')).status, 200);
  });

  it('a category set in Category suggestions takes a video out of kids: its failed check is closed on the Errors page', async () => {
    const t = await setup();
    for (const id of ['a', 'b']) await t.add(id);
    t.search.raw.exec("UPDATE kids_checks SET state = 'failed' WHERE video_id = 'a'");
    const closed: string[] = [];
    const results = await applyAdminCategory({ db: t.search, reports: t.reports as never, videos: t.videos as never, kidsCheckClosed: (id) => void closed.push(id) }, ['a', 'b'], { kind: 'set', category: 'fiqh' }, 'staff-1');
    assert.deepEqual([results.map((r) => r.ok), closed], [[true, true], ['a']]);
  });

  it('only staff who review: no creator, no signed-in member', async () => {
    const t = await setup();
    await t.add('a');
    const key = (await getKidsCheck(t.search, 'a'))!.content_key;
    for (const roles of [[], ['user'], ['creator']]) {
      const who = t.as(roles);
      for (const res of [await who.get('/'), await who.get('/a'), await who.post('/a/decision', { suitable: true, contentKey: key }), await who.post('/a/recheck'), await who.put('/settings', { enabled: false })]) assert.equal(res.status, 403, roles.join());
    }
    assert.equal(t.kids('a'), 1);
    assert.equal((await t.as(['content_reviewer']).get('/')).status, 200);
    assert.equal((await t.as(['content_reviewer']).put('/settings', { enabled: false })).status, 403, 'settings are for admins');
  });

  it('a person says suitable or keeps it out; an edit since the page was opened is a conflict', async () => {
    const t = await setup();
    await t.add('a');
    await t.result('a', 'not_suitable', VIOLENCE);
    const staff = t.as(['moderator']);
    const opened = (await staff.get('/a')).json.result;
    assert.equal(opened.video.kidsCategory, true);
    assert.equal(opened.log.length, 1);
    t.videos.set('a', video('a', { title: 'Another title' }));
    await syncSearchDocument(t.search, 'video', 'a', video('a', { title: 'Another title' }), { version: 2 });
    const stale = await staff.post('/a/decision', { suitable: true, contentKey: opened.contentKey });
    assert.deepEqual([stale.status, stale.json.code], [409, 'kids_changed_since']);
    assert.equal(t.kids('a'), 1);
    const now = (await staff.get('/a')).json.result;
    const done = await staff.post('/a/decision', { suitable: true, contentKey: now.contentKey });
    assert.equal(done.status, 200);
    assert.deepEqual([done.json.result.state, done.json.result.decidedBy, done.json.result.needsDecision, t.kids('a')], ['suitable', 'person', false, 2]);
    await staff.post('/a/decision', { suitable: false, contentKey: now.contentKey });
    assert.equal(t.kids('a'), 1);
    assert.deepEqual(await t.audit(), [['kids_suitable', 'a', 'staff-1'], ['kids_not_suitable', 'a', 'staff-1']]);
    assert.equal((await staff.get('/a')).json.result.history.length, 2);
    assert.equal((await staff.post('/a/decision', { suitable: 'yes', contentKey: now.contentKey })).status, 400);
    assert.equal(t.videos.read('a').isPublic, true, 'still published');
  });

  it('an age-restricted video can be kept out, never called suitable', async () => {
    const t = await setup();
    await t.add('a', { ageRestricted: true });
    await t.result('a', 'not_suitable', [{ code: 'age_restricted', level: 'clear' }]);
    const staff = t.as(['super_admin']);
    const opened = (await staff.get('/a')).json.result;
    assert.equal(opened.video.ageRestricted, true);
    const refused = await staff.post('/a/decision', { suitable: true, contentKey: opened.contentKey });
    assert.deepEqual([refused.status, refused.json.code, t.kids('a')], [409, 'kids_age_restricted', 1]);
    assert.deepEqual(await t.audit(), []);
    assert.equal((await staff.post('/a/decision', { suitable: false, contentKey: opened.contentKey })).status, 200);
  });

  it('a damaged record: its page opens, it can be checked again or kept out, and not called suitable', async () => {
    const t = await setup();
    await t.add('a');
    t.videos.set('a', video('a'));
    const get = t.videos.get.bind(t.videos);
    t.videos.get = (async (key: string) => ({ ...(await get(key)), text: async () => '{"id":"a","title":' })) as never;
    const staff = t.as(['moderator']);
    const opened = await staff.get('/a');
    assert.deepEqual([opened.status, opened.json.result.video], [200, null]);
    const key = opened.json.result.contentKey;
    assert.equal((await staff.post('/a/decision', { suitable: true, contentKey: key })).status, 404);
    assert.equal(t.kids('a'), 1);
    assert.equal((await staff.post('/a/recheck')).status, 200);
    assert.equal((await staff.post('/a/decision', { suitable: false, contentKey: key })).status, 200);
  });

  it('after an action api-videos drops the lists it cached; when it cannot, the action still stands', async () => {
    const t = await setup();
    await t.add('a');
    await t.result('a', 'suitable');
    const staff = t.as(['moderator']);
    const key = (await staff.get('/a')).json.result.contentKey;
    assert.deepEqual(t.internal, [], 'reading changes nothing');
    assert.equal((await staff.post('/a/decision', { suitable: false, contentKey: 'old' })).status, 409);
    assert.deepEqual(t.internal, [], 'nor does a refused action');
    assert.equal((await staff.post('/a/decision', { suitable: false, contentKey: key })).status, 200);
    assert.deepEqual(t.internal, [['POST', 'https://videos.internal/internal/kids-check/changed', 'k']]);
    t.videosApi.fetch = async () => { throw new Error('down'); };
    assert.deepEqual([(await staff.post('/a/decision', { suitable: true, contentKey: key })).status, t.kids('a')], [200, 2]);
  });

  it('moving to another category ends the check; another kids category is refused', async () => {
    const t = await setup();
    await t.add('a');
    const staff = t.as(['admin']);
    assert.equal((await staff.post('/a/move', { category: 'islamic_kids' })).json.code, 'kids_still_kids');
    assert.equal((await staff.post('/a/move', { category: 'made_up' })).status, 400);
    const moved = await staff.post('/a/move', { category: 'islamic_history' });
    assert.equal(moved.status, 200);
    assert.equal(moved.json.result, null, 'no longer a video for kids');
    assert.equal(t.videos.read('a').category, 'islamic_history');
    assert.equal(t.kids('a'), 0);
    assert.equal((await staff.get('/a')).status, 404);
  });

  it('the mark comes off a marked video, not one its category makes for kids', async () => {
    const t = await setup();
    await t.add('marked', { category: 'fiqh', importedFrom: { madeForKids: true } });
    await t.add('both', { madeForKids: true });
    const staff = t.as(['admin']);
    assert.equal((await staff.post('/both/unmark')).json.code, 'kids_kids_category');
    assert.equal((await staff.post('/marked/unmark')).status, 200);
    assert.equal(t.videos.read('marked').madeForKids, false, 'its own "no" also overrides the import');
    assert.equal(t.kids('marked'), 0);
    assert.deepEqual(await t.audit(), [['kids_unmark', 'marked', 'staff-1']]);
  });

  it('check again queues it and takes it off the kids places meanwhile', async () => {
    const t = await setup();
    await t.add('a');
    await t.result('a', 'suitable');
    assert.equal(t.kids('a'), 2);
    assert.equal((await t.as(['moderator']).post('/a/recheck')).json.result.state, 'waiting');
    assert.equal(t.kids('a'), 1);
    assert.deepEqual(t.messages.map((m) => [m.type, m.payload]), [[MessageType.KidsCheck, { videoId: 'a' }]]);
  });

  it('waiting for its transcript: its caption job comes with the list and the page, and is no longer named once it is there', async () => {
    const t = await setup();
    await t.add('a');
    await t.add('line');
    t.search.raw.exec("UPDATE kids_checks SET wait_reason = 'transcript', transcript_job = CASE video_id WHEN 'a' THEN 'job-a' END");
    const staff = t.as(['content_reviewer']);
    const list = (await staff.get('/?view=waiting')).json.result;
    assert.deepEqual(list.items.map((i: any) => [i.videoId, i.state, i.waitReason, i.transcriptJob]).sort(), [['a', 'waiting', 'transcript', 'job-a'], ['line', 'waiting', 'transcript', null]]);
    assert.equal((await staff.get('/a')).json.result.transcriptJob, 'job-a');
    await t.result('a', 'suitable');
    assert.equal((await staff.get('/a')).json.result.transcriptJob, null);
  });

  it('a transcript that failed: a person’s decision closes it on the Errors page; "Check again" tries a new one and leaves it open until then', async (t0) => {
    const t = await setup();
    const closed: string[] = [];
    Object.assign(t.env, { ERRORS_INGEST_URL: 'https://errors.test' });
    t0.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      closed.push(...JSON.parse(String(init.body)).resolved.map((x: { key: string }) => x.key));
      return new Response('{}');
    });
    for (const id of ['a', 'b']) {
      await t.add(id);
      t.search.raw.prepare('UPDATE kids_checks SET transcript_job = ? WHERE video_id = ?').run(`job-${id}`, id);
      await t.result(id, 'needs_person', [{ code: 'transcript_failed', level: 'possible' }]);
    }
    const staff = t.as(['moderator']);
    const key = (await staff.get('/a')).json.result.contentKey;
    assert.equal((await staff.get('/a')).json.result.transcriptJob, 'job-a');
    await staff.post('/a/decision', { suitable: true, contentKey: key });
    await staff.post('/b/recheck');
    await new Promise((done) => setTimeout(done, 20));
    assert.deepEqual(closed, [kidsCheckNeedsActionKey('a'), captionJobNeedsActionKey('job-a')]);
    const again = (await getKidsCheck(t.search, 'b'))!;
    assert.deepEqual([again.state, again.transcript_job, again.transcript_from > 0], ['waiting', null, true]);
  });

  it('held for possible child abuse: no picture for anyone here, and only senior reviewers decide, also after an edit', async () => {
    const t = await setup();
    await t.add('a', { description: 'D', tags: ['one'] });
    await t.result('a', 'needs_person', [{ code: 'child_safety', level: 'possible' }, ...VIOLENCE]);
    const [admin, senior] = [t.as(['admin']), t.as(['senior_reviewer'])];
    const seen = (await admin.get('/')).json.result.items[0];
    assert.deepEqual([seen.restricted, seen.thumbnailUrl, seen.reasons.map((r: any) => r.code)], [true, null, ['child_safety']]);
    const { video: hidden } = (await admin.get('/a')).json.result;
    assert.deepEqual([hidden.thumbnailUrl, hidden.description, hidden.tags], [null, null, []]);
    const whole = (await senior.get('/a')).json.result;
    assert.deepEqual([whole.restricted, whole.held, whole.video.thumbnailUrl, whole.reasons.length], [false, true, null, 2], 'it is looked at in the child safety queue');
    assert.equal((await senior.get('/')).json.result.items[0].thumbnailUrl, null);
    // The creator edits it: the new check has not found anything yet, the hold is still there
    const next = video('a', { title: 'Something harmless' });
    t.videos.set('a', next);
    await syncSearchDocument(t.search, 'video', 'a', next, { version: 2 });
    const key = (await getKidsCheck(t.search, 'a'))!.content_key;
    for (const [path, body] of [['/a/decision', { suitable: true, contentKey: key }], ['/a/decision', { suitable: false, contentKey: key }], ['/a/recheck', {}], ['/a/move', { category: 'fiqh' }], ['/a/unmark', {}]] as const) assert.equal((await admin.post(path, body)).status, 403, path);
    assert.equal((await senior.post('/a/decision', { suitable: false, contentKey: key })).status, 200);
  });

  it('calling a held video suitable needs a fresh sign-in; nothing else does', async () => {
    const t = await setup();
    await t.add('a');
    await t.add('b');
    await t.result('a', 'needs_person', [{ code: 'child_safety', level: 'possible' }]);
    await t.result('b', 'needs_person', VIOLENCE);
    const key = async (id: string) => (await getKidsCheck(t.search, id))!.content_key;
    const stale = t.as(['senior_reviewer'], 3600);
    const refused = await stale.post('/a/decision', { suitable: true, contentKey: await key('a') });
    assert.deepEqual([refused.status, refused.json.code, t.kids('a')], [401, 'step_up_required', 1]);
    assert.equal((await stale.post('/b/decision', { suitable: true, contentKey: await key('b') })).status, 200);
    assert.equal((await stale.post('/a/decision', { suitable: false, contentKey: await key('a') })).status, 200);
    // Ordinary reviewers are told no, not asked to sign in again
    assert.equal((await t.as(['admin'], 3600).post('/a/decision', { suitable: true, contentKey: await key('a') })).status, 403);
    assert.equal((await t.as(['senior_reviewer'], 10).post('/a/decision', { suitable: true, contentKey: await key('a') })).status, 200);
    assert.equal(t.kids('a'), 2);
    // Without the check in front of the router nothing held gets through
    await t.add('c');
    await t.result('c', 'needs_person', [{ code: 'child_safety', level: 'possible' }]);
    assert.equal((await t.as(['senior_reviewer']).post('/c/decision', { suitable: true, contentKey: await key('c') })).status, 409);
  });

  it('a step-up check that cannot read the row asks for the sign-in', async () => {
    const app = new Hono();
    app.use('*', async (c, next) => { c.set('auth' as never, { userId: 's', roles: ['senior_reviewer'] } as never); await next(); });
    app.post('/:id', async (c) => c.json(await kidsSuitableNeedsStepUp(c as never)));
    const ask = async (env: object, body: string) => (await app.request('/a', { method: 'POST', body }, env as never)).json();
    const broken = { SEARCH_DB: { prepare: () => { throw new Error('down'); } } };
    assert.equal(await ask(broken, '{"suitable":true}'), true);
    assert.equal(await ask({}, '{"suitable":true}'), true);
    assert.equal(await ask(broken, '{"suitable":false}'), false);
    assert.equal(await ask(broken, 'nope'), false);
  });

  it('settings: a raised budget wakes what waited; wrong values are refused; audited', async () => {
    const t = await setup();
    await t.add('a');
    t.search.raw.prepare("UPDATE kids_checks SET wait_reason = 'budget', next_at = ?").run(Date.now() + 86_400_000);
    const admin = t.as(['admin']);
    assert.equal((await admin.get('/settings')).json.result.config.enabled, true);
    assert.equal((await admin.put('/settings', { dailyNeuronCap: -1 })).status, 400);
    const saved = await admin.put('/settings', { dailyNeuronCap: 50_000 });
    assert.deepEqual([saved.json.result.config, saved.json.result.woken], [{ enabled: true, dailyNeuronCap: 50_000 }, 1]);
    assert.ok((await getKidsCheck(t.search, 'a'))!.next_at! <= Date.now());
    assert.deepEqual((await t.audit()).map((a: any) => a[0]), ['kids_check_config']);
  });
});

describe('one\'s own video', () => {
  const ACTIONS = async (t: Awaited<ReturnType<typeof setup>>) => {
    const contentKey = (await getKidsCheck(t.search, 'mine'))!.content_key;
    return [['/mine/decision', { suitable: true, contentKey }], ['/mine/decision', { suitable: false, contentKey }], ['/mine/move', { category: 'fiqh' }], ['/mine/unmark', {}]] as const;
  };
  for (const role of ['content_reviewer', 'senior_reviewer', 'moderator', 'admin']) {
    it(`${role}: someone else decides; running the check again is allowed`, async () => {
      const t = await setup();
      await t.add('mine', { userId: 'staff-1', madeForKids: true });
      await t.result('mine', 'not_suitable', VIOLENCE);
      for (const [path, body] of await ACTIONS(t)) {
        const res = await t.as([role]).post(path, body);
        assert.deepEqual([res.status, res.json.code], [403, 'own_item'], path);
      }
      assert.deepEqual(await t.audit(), []);
      assert.equal((await t.as([role]).post('/mine/recheck')).status, 200);
    });
  }

  it('a super admin may, and the record says it was their own', async () => {
    for (const index of [0, 1, 2, 3]) {
      const t = await setup();
      await t.add('mine', { userId: 'staff-1', madeForKids: true, ...(index === 3 ? { category: 'fiqh' } : {}) });
      await t.result('mine', 'not_suitable', VIOLENCE);
      const [path, body] = (await ACTIONS(t))[index]!;
      assert.equal((await t.as(['super_admin']).post(path, body)).status, 200, `${index} ${path}`);
      const row = (await t.reports.prepare('SELECT details_json FROM moderation_actions').first<{ details_json: string }>())!;
      assert.equal(JSON.parse(row.details_json).ownItem, true, path);
    }
  });
});
