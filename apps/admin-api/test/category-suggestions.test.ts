/**
 * Admin review of AI category suggestions against the real schemas (SEARCH_DB
 * from api-videos, REPORTS_DB from this app; node:sqlite) and an in-memory R2
 * bucket with etags: review queues, bulk accept/change (index kept in sync,
 * owner changes win), retry, the idempotent backfill, settings and audit.
 */
import { Hono } from 'hono';
import categorySuggestionsRouter from '../src/routers/categorySuggestions.router';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  MessageType,
  getCategorySuggestion,
  markCategorySuggestionPending,
  recordCategorySuggestionResult,
  syncSearchDocument,
  type SearchDb,
} from '@al-ummah/shared-types';
import { MemoryR2 } from './r2-fake';
import { sqliteD1 } from './d1-sqlite';
import {
  applyAdminCategory,
  backfillPage,
  isVideoKey,
  lastBackfill,
  listSuggestions,
  readCategorizeConfig,
  retrySuggestions,
  suggestionStats,
  writeCategorizeConfig,
  type D1Like,
} from '../src/lib/categorySuggestions';

const NOW = Date.parse('2026-11-09T12:00:00Z');

function searchD1(): SearchDb & { raw: DatabaseSync } {
  const raw = new DatabaseSync(':memory:');
  const dir = join(process.cwd(), '..', 'api-videos', 'migrations', 'search');
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) raw.exec(readFileSync(join(dir, f), 'utf8'));
  const exec = (sql: string, args: unknown[]) => {
    const stmt = raw.prepare(sql);
    const params = args.map((a) => (a === undefined ? null : typeof a === 'boolean' ? (a ? 1 : 0) : a)) as never[];
    if (/^\s*(SELECT|WITH)/i.test(sql) || /RETURNING/i.test(sql)) return { results: stmt.all(...params).map((r) => ({ ...r })), success: true };
    stmt.run(...params);
    return { results: [], success: true };
  };
  const statement = (sql: string, args: unknown[] = []): any => ({
    bind: (...next: unknown[]) => statement(sql, next),
    first: async () => (exec(sql, args).results[0] as unknown) ?? null,
    all: async () => exec(sql, args),
    run: async () => exec(sql, args),
    _exec: () => exec(sql, args),
  });
  return { raw, prepare: (sql: string) => statement(sql), batch: async (list: any[]) => list.map((s) => s._exec()) } as never;
}

const video = (id: string, extra: Record<string, unknown> = {}) => ({ id, title: `Video ${id}`, userId: 'u1', channelId: 'c1', channelName: 'Mostafa Elbadry', isPublic: true, uploadStatus: 'ready', dateCreated: '2026-11-01T00:00:00Z', ...extra });

class Queue {
  messages: any[] = [];
  async send(m: unknown) { this.messages.push(m); }
  async sendBatch(list: Array<{ body: unknown }>) { this.messages.push(...list.map((x) => x.body)); }
}

async function setup() {
  const db = searchD1();
  const reports = sqliteD1() as unknown as D1Like;
  const videos = new MemoryR2();
  const queue = new Queue();
  // v-ai: backfilled by the AI (fiqh, 0.42); v-sure: AI 0.9; v-low: AI answered, wrote nothing; v-fail: failed; v-owner: owner changed it since
  const seed = async (id: string, data: Record<string, unknown>, row?: { status: string; category?: string; confidence?: number; applied?: boolean; reason?: string }) => {
    videos.set(id, video(id, data));
    await syncSearchDocument(db, 'video', id, video(id, data), { version: 1 });
    if (!row) return;
    await markCategorySuggestionPending(db, { subjectId: id, subjectType: 'video', reason: (row.reason ?? 'backfill') as never, now: NOW - 1000 });
    await recordCategorySuggestionResult(db, id, {
      status: row.status as never,
      scores: row.category ? [{ category: row.category as never, confidence: row.confidence ?? 0.5 }, { category: 'islamic_lectures' as never, confidence: 0.1 }] : undefined,
      model: row.category ? 'm' : undefined,
      applied: row.applied,
      error: row.status === 'failed' ? 'upstream 503' : undefined,
      now: NOW - 1000,
    });
  };
  await seed('v-ai', { category: 'fiqh', categorySource: 'ai' }, { status: 'done', category: 'fiqh', confidence: 0.42, applied: true });
  await seed('v-sure', { category: 'hadith_studies', categorySource: 'ai' }, { status: 'done', category: 'hadith_studies', confidence: 0.9, applied: true });
  await seed('v-low', {}, { status: 'done', category: 'dawah', confidence: 0.3, applied: false, reason: 'upload' });
  await seed('v-fail', {}, { status: 'failed' });
  await seed('v-owner', { category: 'ramadan', categorySource: 'uploader' }, { status: 'done', category: 'fiqh', confidence: 0.8, applied: true });
  await seed('v-none', {});
  videos.set('likes/v-ai', { id: 'x' });
  videos.set('index:recent-videos', { id: 'index:recent-videos' });
  return { db, reports, videos, queue };
}

describe('category suggestion review', () => {
  it('lists the review queue least-confident first, with the video; flagged and needs-category queues', async () => {
    const { db, videos } = await setup();
    const review = await listSuggestions(db, videos, { view: 'review' }, NOW);
    assert.deepEqual(review.items.map((i) => i.videoId), ['v-ai', 'v-owner', 'v-sure']);
    assert.deepEqual(review.items[0].video && { title: review.items[0].video.title, channel: review.items[0].video.channelName, source: review.items[0].video.categorySource }, { title: 'Video v-ai', channel: 'Mostafa Elbadry', source: 'ai' });
    assert.equal(review.items[0].options.length, 2);
    assert.deepEqual((await listSuggestions(db, videos, { view: 'flagged' }, NOW)).items.map((i) => [i.videoId, i.lastError]), [['v-fail', 'upstream 503']]);
    assert.deepEqual((await listSuggestions(db, videos, { view: 'needs_category' }, NOW)).items.map((i) => i.videoId), ['v-low']);
    assert.deepEqual((await listSuggestions(db, videos, { view: 'review', category: 'fiqh' }, NOW)).items.map((i) => i.videoId), ['v-ai', 'v-owner']);
    assert.deepEqual((await listSuggestions(db, videos, { view: 'all', videoId: 'v-sure' }, NOW)).items.map((i) => i.videoId), ['v-sure']);
  });

  it('a pending job untouched for an hour is flagged as stuck', async () => {
    const { db, videos } = await setup();
    await markCategorySuggestionPending(db, { subjectId: 'v-none', subjectType: 'video', reason: 'upload', now: NOW - 2 * 3600_000 });
    assert.ok((await listSuggestions(db, videos, { view: 'flagged' }, NOW)).items.some((i) => i.videoId === 'v-none'));
  });

  it('a suggestion that waits out an outage is not stuck before it was due again', async () => {
    const { db, videos } = await setup();
    await markCategorySuggestionPending(db, { subjectId: 'v-none', subjectType: 'video', reason: 'upload', now: NOW });
    for (let n = 0; n < 12; n++) await recordCategorySuggestionResult(db, 'v-none', { status: 'pending', error: '3048: Unknown internal error', attempt: true, now: NOW });
    const flaggedAt = async (hours: number) => (await listSuggestions(db, videos, { view: 'flagged' }, NOW + hours * 3600_000 + 1)).items.some((i) => i.videoId === 'v-none');
    assert.equal(await flaggedAt(3), false);
    assert.equal(await flaggedAt(4), true);
  });

  it('accept keeps the AI category as the admin\'s, records the outcome and audits; an owner\'s later change wins', async () => {
    const { db, reports, videos } = await setup();
    const results = await applyAdminCategory({ db, reports, videos }, ['v-ai', 'v-owner', 'v-none'], { kind: 'accept' }, 'admin-1', NOW);
    assert.deepEqual(results.map((r) => [r.videoId, r.ok, r.error ?? null]), [['v-ai', true, null], ['v-owner', false, 'changed_since'], ['v-none', false, 'no_suggestion']]);
    assert.deepEqual({ c: videos.read('v-ai').category, s: videos.read('v-ai').categorySource }, { c: 'fiqh', s: 'admin' });
    assert.deepEqual({ c: videos.read('v-owner').category, s: videos.read('v-owner').categorySource }, { c: 'ramadan', s: 'uploader' });
    assert.deepEqual(await getCategorySuggestion(db, 'v-ai').then((r) => [r!.outcome, r!.final_category, r!.reviewed_by]), ['accepted', 'fiqh', 'admin-1']);
    const auditRow = await reports.prepare("SELECT action, actor_id, subject_id, category FROM moderation_actions WHERE action = 'category_accept'").first<Record<string, unknown>>();
    assert.deepEqual({ ...auditRow }, { action: 'category_accept', actor_id: 'admin-1', subject_id: 'v-ai', category: 'fiqh' });
  });

  it('set changes the category on each video and keeps the search index in sync', async () => {
    const { db, reports, videos } = await setup();
    const results = await applyAdminCategory({ db, reports, videos }, ['v-sure', 'v-low'], { kind: 'set', category: 'quran_tafsir' }, 'admin-1', NOW);
    assert.ok(results.every((r) => r.ok));
    for (const id of ['v-sure', 'v-low']) {
      assert.deepEqual({ c: videos.read(id).category, s: videos.read(id).categorySource, title: videos.read(id).title }, { c: 'quran_tafsir', s: 'admin', title: `Video ${id}` });
      assert.deepEqual({ ...(db.raw.prepare('SELECT category FROM search_videos WHERE id = ?').get(id) as object) }, { category: 'quran_tafsir' });
    }
    assert.equal((await getCategorySuggestion(db, 'v-sure'))!.outcome, 'changed');
    const stats = await suggestionStats(db, NOW);
    assert.deepEqual(stats.byCategory.find((c) => c.category === 'quran_tafsir'), { category: 'quran_tafsir', videos: 2, aiUnreviewed: 0 });
    assert.equal(stats.views.reviewed, 2);
  });

  it('retry re-queues flagged suggestions, keeping their reason', async () => {
    const { db, reports, queue } = await setup();
    await retrySuggestions({ db, reports, queue }, ['v-fail'], 'admin-1', NOW);
    assert.deepEqual(queue.messages.map((m) => [m.type, m.payload.subjectId, m.payload.reason]), [[MessageType.CategorySuggest, 'v-fail', 'retry']]);
    assert.deepEqual(await getCategorySuggestion(db, 'v-fail').then((r) => [r!.status, r!.reason, r!.attempts, r!.last_error]), ['pending', 'backfill', 0, null]);
  });

  it('a key of the videos bucket that is not a video is never shown, set or queued', async () => {
    const { db, reports, videos, queue } = await setup();
    const key = 'livestream:s1';
    await videos.put(key, JSON.stringify({ id: 's1', title: 'stream' }));
    await markCategorySuggestionPending(db, { subjectId: key, subjectType: 'video', reason: 'upload', now: NOW - 2 * 3600_000 });
    const item = (await listSuggestions(db, videos, { view: 'all', videoId: key }, NOW)).items[0];
    assert.ok(!JSON.stringify(item ?? {}).includes('stream"'));
    assert.deepEqual((await applyAdminCategory({ db, reports, videos }, [key], { kind: 'set', category: 'fiqh' }, 'admin-1', NOW)).map((r) => [r.ok, r.error]), [[false, 'video_missing']]);
    assert.deepEqual((await retrySuggestions({ db, reports, queue }, [key], 'admin-1', NOW)).map((r) => [r.ok, r.error]), [[false, 'video_missing']]);
    assert.equal(queue.messages.length, 0);
    assert.deepEqual(videos.read(key), { id: 's1', title: 'stream' });
  });

  it('the last backfill run is known afterwards: its totals over every page, and where to continue', async () => {
    const { db, reports, videos, queue } = await setup();
    const env = { db, reports, videos, queue };
    const page = (dryRun: boolean, minute: number, cursor?: string | null) => backfillPage(env, { dryRun, limit: 3, cursor: cursor ?? undefined }, 'admin-1', NOW + minute * 60_000);
    assert.equal(await lastBackfill(reports, NOW), null);

    // A run given up half way, then a dry run: neither is counted in the next one
    await page(false, 0);
    const dry = await page(true, 1);
    assert.deepEqual(await lastBackfill(reports, NOW), { page: dry, totals: { scanned: dry.scanned, queued: 0 }, at: new Date(NOW + 60_000).toISOString() });

    const first = await page(false, 2);
    assert.ok(first.nextCursor);
    assert.equal((await lastBackfill(reports, NOW))!.page.nextCursor, first.nextCursor);
    let last = first;
    let minute = 3;
    const all = { scanned: first.scanned, queued: first.queued };
    // A dry run in between is the last one until the real one goes on, and changes nothing in its totals
    await page(true, minute++);
    assert.equal((await lastBackfill(reports, NOW))!.page.dryRun, true);
    while (last.nextCursor) {
      last = await page(false, minute++, last.nextCursor);
      all.scanned += last.scanned;
      all.queued += last.queued;
    }
    const known = (await lastBackfill(reports, NOW))!;
    assert.deepEqual([known.totals, known.page.done, known.totals.scanned], [all, true, 6]);
    assert.equal(await lastBackfill(reports, NOW + 31 * 86_400_000), null, 'an old run is not offered');
  });

  it('finding the last run reads two rows at most, never the log', async () => {
    const { db, reports, videos, queue } = await setup();
    await backfillPage({ db, reports, videos, queue }, { dryRun: true }, 'admin-1', NOW);
    const asked: string[] = [];
    const watched = { prepare: (sql: string) => { asked.push(sql); return reports.prepare(sql); } } as unknown as D1Like;
    assert.ok(await lastBackfill(watched, NOW));
    assert.equal(asked.length, 2);
    for (const sql of asked) {
      assert.match(sql, /LIMIT 1$/);
      const { results } = await reports.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind('category_backfill', 'category_backfill').all<{ detail: string }>();
      assert.deepEqual(results!.map((r) => r.detail), ['SEARCH moderation_actions USING INDEX idx_modact_subject (subject_type=? AND subject_id=?)'], 'by the index, without sorting');
    }
  });

  it('only who may run the backfill gets the last one', async () => {
    const { db, reports, videos, queue } = await setup();
    await backfillPage({ db, reports, videos, queue }, { dryRun: true }, 'admin-1');
    for (const [role, seen] of [['moderator', false], ['admin', true]] as const) {
      const app = new Hono();
      app.use('*', async (c, next) => {
        c.set('auth' as never, { userId: 'staff-1', roles: [role] } as never);
        return next();
      });
      app.route('/', categorySuggestionsRouter as never);
      const res = (await (await app.request('/stats', {}, { SEARCH_DB: db, REPORTS_DB: reports, videos } as never)).json()) as { result: { backfill: unknown } };
      assert.equal(!!res.result.backfill, seen, role);
    }
  });

  it('backfill: dry run only counts; the real run queues each uncategorised video once; a re-run queues nothing', async () => {
    const { db, reports, videos, queue } = await setup();
    const dry = await backfillPage({ db, reports, videos, queue }, { dryRun: true }, 'admin-1', NOW);
    assert.deepEqual({ scanned: dry.scanned, candidates: dry.candidates, alreadyHandled: dry.alreadyHandled, withCategory: dry.withCategory, queued: dry.queued, done: dry.done }, { scanned: 6, candidates: 3, alreadyHandled: 2, withCategory: 3, queued: 0, done: true });
    assert.equal(queue.messages.length, 0);

    const run = await backfillPage({ db, reports, videos, queue }, { dryRun: false }, 'admin-1', NOW);
    assert.equal(run.queued, 1);
    assert.deepEqual(queue.messages.map((m) => [m.payload.subjectId, m.payload.reason]), [['v-none', 'backfill']]);
    assert.equal((await getCategorySuggestion(db, 'v-none'))!.reason, 'backfill');

    const again = await backfillPage({ db, reports, videos, queue }, { dryRun: false }, 'admin-1', NOW);
    assert.equal(again.queued, 0);
    assert.equal(queue.messages.length, 1);
    const audits = await reports.prepare("SELECT COUNT(*) AS n FROM moderation_actions WHERE action LIKE 'category_backfill%'").first<{ n: number }>();
    assert.equal(Number(audits!.n), 3);
    assert.equal(isVideoKey('likes/v1'), false);
    assert.equal(isVideoKey('index:recent-videos'), false);
  });

  it('settings: validated, merged, audited', async () => {
    const { reports } = await setup();
    assert.deepEqual(await readCategorizeConfig(reports).then(({ enabled, dailyNeuronCap, threshold }) => ({ enabled, dailyNeuronCap, threshold })), { enabled: true, dailyNeuronCap: 20000, threshold: 0.6 });
    assert.match((await writeCategorizeConfig(reports, { threshold: 0.1 }, 'admin-1'))!, /threshold/);
    assert.equal(await writeCategorizeConfig(reports, { dailyNeuronCap: 5000 }, 'admin-1'), null);
    assert.equal(await writeCategorizeConfig(reports, { threshold: 0.7 }, 'admin-1'), null);
    const config = await readCategorizeConfig(reports);
    assert.deepEqual({ cap: config.dailyNeuronCap, threshold: config.threshold, by: config.updatedBy }, { cap: 5000, threshold: 0.7, by: 'admin-1' });
  });

  it('settings: every change writes the switch for the upload form (api-videos reads it; hidden when off)', async () => {
    const { reports } = await setup();
    const puts = new Map<string, string>();
    const mirror = { put: async (key: string, value: string) => void puts.set(key, value) };
    assert.equal(await writeCategorizeConfig(reports, { enabled: false }, 'admin-1', Date.now(), mirror), null);
    assert.equal(JSON.parse(puts.get('categorize/visibility.json')!).enabled, false);
    assert.equal(await writeCategorizeConfig(reports, { threshold: 0.7 }, 'admin-1', Date.now(), mirror), null);
    assert.equal(JSON.parse(puts.get('categorize/visibility.json')!).enabled, false, 'a later change keeps the switch');
    assert.equal(await writeCategorizeConfig(reports, { enabled: true }, 'admin-1', Date.now(), mirror), null);
    assert.equal(JSON.parse(puts.get('categorize/visibility.json')!).enabled, true);
    const failing = { put: async () => { throw new Error('R2 down'); } };
    assert.match((await writeCategorizeConfig(reports, { enabled: false }, 'admin-1', Date.now(), failing))!, /Save again/);
  });

  it('the pictures come signed; a video held for child safety shows none and is not asked for; without api-videos the list still opens', async () => {
    const { db, videos, reports } = await setup();
    for (const id of ['v-ai', 'v-owner']) videos.set(id, video(id, { thumbnailUrl: `https://img.test/${id}.jpg` }));
    db.raw.prepare("INSERT INTO kids_checks (video_id, state, active, safety_hold, created_at, updated_at) VALUES ('v-owner', 'needs_person', 1, 1, 1, 1)").run();
    const asked: string[][] = [];
    let up = true;
    const VIDEOS = {
      fetch: async (_url: string, init?: RequestInit) => {
        if (!up) return new Response('no', { status: 503 });
        const { items } = JSON.parse(String(init?.body)) as { items: Array<{ id: string; thumbnailUrl: string }> };
        asked.push(items.map((x) => x.id));
        return Response.json({ success: true, result: items.map((x) => ({ ...x, thumbnailUrl: `${x.thumbnailUrl}?token=t` })) });
      },
    };
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('auth' as never, { userId: 'staff-1', roles: ['admin'] } as never);
      return next();
    });
    app.route('/', categorySuggestionsRouter as never);
    const pictures = async () => {
      const res = await app.request('/?view=all', {}, { SEARCH_DB: db, REPORTS_DB: reports, videos, VIDEOS, INTERNAL_API_KEY: 'k' } as never);
      assert.equal(res.status, 200, await res.clone().text());
      const { result } = (await res.json()) as { result: { items: Array<{ videoId: string; video: { thumbnailUrl: string | null } }> } };
      return Object.fromEntries(result.items.map((x) => [x.videoId, x.video.thumbnailUrl]));
    };
    const signed = await pictures();
    assert.deepEqual([signed['v-ai'], signed['v-owner'], signed['v-low']], ['https://img.test/v-ai.jpg?token=t', null, null]);
    assert.deepEqual(asked, [['v-ai']]);
    up = false;
    assert.equal((await pictures())['v-ai'], 'https://img.test/v-ai.jpg');
  });

  it('a video under a takedown is only for super admins: not listed, and no change to it', async () => {
    const { db, videos, reports, queue } = await setup();
    await reports.prepare("INSERT INTO csam_cases (id, matched_url, url_key, source, status, detected_at, created_by, created_at, updated_at, item_type, item_id) VALUES ('case-1', 'u', 'k', 'paste', 'contained', 'x', 'a', 'x', 'x', 'video', 'v-ai')").bind().run();
    const as = (role: string) => {
      const app = new Hono();
      app.use('*', async (c, next) => {
        c.set('auth' as never, { userId: 'staff-1', roles: [role] } as never);
        return next();
      });
      app.route('/', categorySuggestionsRouter as never);
      return (path: string, body?: unknown) => app.request(path, body ? { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}, { SEARCH_DB: db, REPORTS_DB: reports, videos, queue } as never, { waitUntil: () => undefined, passThroughOnException: () => undefined } as never);
    };
    const listed = async (role: string) => ((await (await as(role)('/?view=all')).json()) as { result: { items: Array<{ videoId: string }> } }).result.items.some((i) => i.videoId === 'v-ai');
    assert.deepEqual([await listed('moderator'), await listed('admin'), await listed('super_admin')], [false, false, true]);
    const totals = async (role: string) => {
      const one = (await (await as(role)('/?view=all&videoId=v-ai')).json()) as { result: { total: number } };
      const stats = (await (await as(role)('/stats')).json()) as { result: { views: Record<string, number>; byStatus: Record<string, number> } };
      return [one.result.total, stats.result.views.all, stats.result.views.review, stats.result.byStatus.done];
    };
    assert.deepEqual([await totals('admin'), await totals('super_admin')], [[0, 4, 2, 3], [1, 5, 3, 4]]);
    const admin = as('admin');
    for (const [path, body] of [['/accept', { videoIds: ['v-sure', 'v-ai'] }], ['/set', { videoIds: ['v-ai'], category: 'hadith_studies' }], ['/retry', { videoIds: ['v-ai'] }]] as const) assert.equal((await admin(path, body)).status, 403, path);
    assert.deepEqual([videos.read('v-ai').categorySource, videos.read('v-sure').categorySource, queue.messages.length], ['ai', 'ai', 0]);
    assert.equal((await admin('/accept', { videoIds: ['v-sure'] })).status, 200);
    assert.equal((await as('super_admin')('/accept', { videoIds: ['v-ai'] })).status, 200);
  });
});

