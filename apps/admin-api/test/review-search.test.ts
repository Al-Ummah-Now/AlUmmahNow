/**
 * Searching the video review queue (docs/specs/VIDEO-REVIEW.md §6) against the real reports schema with a fake
 * api-videos: title and channel in both languages, every tab, pages, who may find what, and what a search may read.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { REVIEW_QUEUE_TABS, clearVideoReviewSettingsCache } from '@al-ummah/shared-types';
import reviewRouter from '../src/routers/review.router';
import { SEARCH_ROWS, searchWindowSql } from '../src/lib/review/queue';
import { adminMiddleware } from '../src/middleware/auth';
import { sqliteD1 } from './d1-sqlite';
import { MemoryR2 } from './r2-fake';

const at = (n: number) => new Date(Date.parse('2026-12-01T00:00:00Z') + n * 60_000).toISOString();
/** What puts a row in each tab */
const IN_TAB: Record<string, (when: string) => Record<string, unknown>> = {
  action_needed: (when) => ({ status: 'in_review', checked_at: when, sla_due_at: when }),
  checking: () => ({ status: 'checking' }),
  passed: (when) => ({ status: 'approved', checked_at: when }),
  history: (when) => ({ status: 'rejected', checked_at: when, sla_due_at: when, decision: 'reject', decided_at: when, decided_by: 'rev2' }),
  shadow: (when) => ({ status: 'shadow', checked_at: when }),
};

function setup() {
  clearVideoReviewSettingsCache();
  const db = sqliteD1();
  const queries: string[] = [];
  const prepare = db.prepare.bind(db);
  db.prepare = (sql: string) => (queries.push(sql), prepare(sql));
  const names: Record<string, object> = {};
  const people: Record<string, object> = {};
  const lookups: { items: { type: string; id: string }[] }[] = [];
  let up = true;
  const env = {
    REPORTS_DB: db,
    global_settings: new MemoryR2(),
    VIDEOS: {
      fetch: async (_url: RequestInfo, init?: RequestInit) => {
        if (!up) return new Response('{}', { status: 503 });
        const asked = JSON.parse(String(init?.body));
        lookups.push(asked);
        const items = asked.items.map((i: any) => ({ ...i, found: false, title: null, ownerId: null, channelId: null, channelName: null, ...names[`${i.type}:${i.id}`] }));
        return Response.json({ success: true, result: { items, users: asked.users.map((id: string) => ({ id, found: false, displayName: null, userName: null, email: null, isBanned: false, ...people[id] })) } });
      },
    },
    INTERNAL_API_KEY: 'k',
  };
  const name = (key: string, title: string, titleLocalized?: { en?: string; ar?: string }) => (names[key] = { found: true, title, titleLocalized });
  let n = 0;
  const insert = (id: string, tab: string, extra: Record<string, unknown> = {}) => {
    const when = at(n++);
    const row: Record<string, unknown> = { id, subject_type: 'video', subject_id: `v-${id}`, channel_id: 'ch1', owner_id: 'u1', mode: 'enforce', timing: 'pre', created_at: when, updated_at: when, ...IN_TAB[tab]!(when), ...extra };
    const cols = Object.keys(row);
    db.prepare(`INSERT INTO content_reviews (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).bind(...Object.values(row)).run();
  };
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth' as never, { userId: 'rev1', roles: [c.req.header('x-role') ?? 'content_reviewer'], payload: {} } as never);
    await next();
  });
  app.use('/api/*', adminMiddleware as never);
  app.route('/api/review', reviewRouter as never);
  const queue = async (query: Record<string, string>, role = 'content_reviewer') => {
    const res = await app.request(`/api/review/queue?${new URLSearchParams(query)}`, { headers: { 'x-role': role } }, env as never);
    const body = (await res.json()) as any;
    return { status: res.status, body, result: body.result, ids: body.result?.items.map((r: any) => r.id) as string[] };
  };
  return { db, name, people, insert, queue, queries, lookups, down: () => (up = false) };
}

describe('searching the review queue', () => {
  it('finds a title or a channel in English and Arabic, the same in every tab', async () => {
    for (const tab of REVIEW_QUEUE_TABS) {
      const t = setup();
      t.name('channel:ch1', 'Noor Channel', { en: 'Noor Channel', ar: 'قناة النور' });
      t.name('channel:ch2', 'Garden', { ar: 'الحديقة' });
      t.insert('tafsir', tab);
      t.insert('travel', tab, { channel_id: 'ch2' });
      t.insert('nameless', tab, { channel_id: null });
      t.name('video:v-tafsir', 'Tafsir of Surah Al-Kahf', { en: 'Tafsir of Surah Al-Kahf', ar: 'تَفْسِيرُ سورة الكهف ١٨' });
      t.name('video:v-travel', 'رحلة إلى الأندلس');
      for (const [q, ids] of [
        ['tafsir', ['tafsir']],
        ['KAHF surah', ['tafsir']],
        ['noor', ['tafsir']],
        ['tafsir noor', ['tafsir']],
        ['garden', ['travel']],
        // Tashkeel, taa marbuta, hamza and alef forms, the article, digits
        ['تفسير', ['tafsir']],
        ['سوره كهف', ['tafsir']],
        ['18', ['tafsir']],
        ['رحله الي اندلس', ['travel']],
        ['الاندلس', ['travel']],
        ['نور', ['tafsir']],
        ['حديقه', ['travel']],
        ['tafsir garden', []],
        ['fsir', []],
        ['%', []],
      ] as [string, string[]][]) {
        const r = await t.queue({ tab, q });
        assert.deepEqual(r.ids, ids, `${tab}: ${q}`);
        assert.equal(r.result.searchLimited, false);
      }
    }
  });

  it('an account picture is found by its account, an audio track by its video', async () => {
    const t = setup();
    t.insert('picture', 'action_needed', { subject_type: 'profile_picture', subject_id: 'u7', channel_id: null });
    t.insert('track', 'action_needed', { subject_type: 'audio_track', subject_id: 'v9:a1', channel_id: null });
    t.people.u7 = { found: true, displayName: 'Maryam', displayNameLocalized: { ar: 'مريم' } };
    t.name('video:v9', 'Patience');
    assert.deepEqual((await t.queue({ q: 'مريم' })).ids, ['picture']);
    assert.deepEqual((await t.queue({ q: 'patience' })).ids, ['track']);
  });

  it('keeps the order and pages over the matches only, looking names up until the page is full', async () => {
    const t = setup();
    for (let i = 0; i < 250; i++) {
      t.insert(`r${i}`, 'history');
      t.name(`video:v-r${i}`, i % 10 === 0 ? `Lesson ${i}` : `Other ${i}`);
    }
    const seen: string[] = [];
    let cursor = '';
    do {
      const r = await t.queue({ tab: 'history', sort: 'oldest', q: 'lesson', limit: '10', ...(cursor ? { cursor } : {}) });
      seen.push(...r.ids);
      cursor = r.result.nextCursor ?? '';
    } while (cursor);
    assert.deepEqual(seen, Array.from({ length: 25 }, (_, i) => `r${i * 10}`));
    t.lookups.length = 0;
    await t.queue({ tab: 'history', q: 'other', limit: '10' });
    assert.equal(t.lookups.length, 2, 'one for the matches, one for the page');
  });

  it('looks at the newest 500 of the tab and says when it holds more', async () => {
    for (const tab of REVIEW_QUEUE_TABS) {
      const t = setup();
      t.name('channel:ch1', 'Noor');
      for (let i = 0; i < SEARCH_ROWS; i++) t.insert(`r${i}`, tab);
      t.name('video:v-r0', 'Oldest');
      const all = await t.queue({ tab, q: 'oldest' });
      assert.deepEqual([all.ids, all.result.searchLimited], [['r0'], false], tab);
      // Rows of the other tabs take no place
      for (const other of REVIEW_QUEUE_TABS) if (other !== tab) t.insert(`other-${other}`, other);
      assert.deepEqual((await t.queue({ tab, q: 'oldest' })).ids, ['r0'], tab);
      t.insert('newest', tab);
      t.name('video:v-newest', 'Newest');
      t.lookups.length = 0;
      const more = await t.queue({ tab, q: 'oldest' });
      assert.deepEqual([more.ids, more.result.searchLimited], [[], true], tab);
      assert.equal(t.lookups.length, 5);
      assert.ok(t.lookups.every((l) => l.items.length <= 200));
      assert.deepEqual((await t.queue({ tab, q: 'newest' })).ids, ['newest'], tab);
    }
  });

  it('finds nothing the reviewer may not see', async () => {
    const t = setup();
    t.name('channel:ch1', 'Noor');
    t.insert('plain', 'action_needed');
    t.insert('escalated', 'action_needed', { escalate: 1 });
    t.insert('appeal', 'action_needed', { status: 'appealed', appeal_of: 'escalated' });
    t.insert('case', 'action_needed', { subject_id: 'v-case' });
    await t.db.prepare("INSERT INTO csam_cases (id, matched_url, url_key, source, status, detected_at, created_by, created_at, updated_at, item_type, item_id) VALUES ('c1', 'u', 'k', 'paste', 'contained', 'x', 'a', 'x', 'x', 'video', 'v-case')").run();
    assert.deepEqual((await t.queue({ q: 'noor' })).ids, ['plain']);
    assert.deepEqual((await t.queue({ q: 'noor' }, 'senior_reviewer')).ids.sort(), ['appeal', 'escalated', 'plain']);
    assert.deepEqual((await t.queue({ q: 'noor', escalated: '1' }, 'senior_reviewer')).ids.sort(), ['appeal', 'escalated']);
  });

  it('without a search nothing more is read, and the answer is as before', async () => {
    const t = setup();
    t.insert('r1', 'action_needed');
    for (const query of [{}, { q: '' }, { q: '   ' }] as Record<string, string>[]) {
      t.queries.length = t.lookups.length = 0;
      const r = await t.queue(query);
      assert.deepEqual(r.ids, ['r1']);
      assert.ok(!('searchLimited' in r.result));
      assert.equal(t.queries.filter((s) => s.includes('content_reviews')).length, 1);
      assert.equal(t.lookups.length, 1);
    }
  });

  it('names that cannot be read are an error, never "nothing found"', async () => {
    const t = setup();
    t.insert('r1', 'action_needed');
    t.down();
    assert.equal((await t.queue({})).status, 200);
    const r = await t.queue({ q: 'noor' });
    assert.deepEqual([r.status, r.body.code], [503, 'search_unavailable']);
  });

  it('every tab reads its newest rows in the order of an index, never the table', async () => {
    const t = setup();
    for (const tab of REVIEW_QUEUE_TABS) {
      for (const senior of [false, true]) {
        const plan = (await t.db.prepare(`EXPLAIN QUERY PLAN ${searchWindowSql(tab, senior)}`).bind(SEARCH_ROWS + 1).all<{ id: number; parent: number; detail: string }>()).results;
        const reads = plan.filter((p) => p.detail.includes('content_reviews'));
        assert.ok(reads.length > 0 && reads.every((p) => /^(SEARCH|SCAN) content_reviews USING (COVERING )?INDEX idx_content_reviews_(queue \(status=\? AND escalate=\?|decided)/.test(p.detail)), `${tab}: ${JSON.stringify(plan)}`);
        for (const read of reads) assert.ok(!plan.some((p) => p.parent === read.parent && p.detail.includes('TEMP B-TREE')), `${tab} sorts: ${JSON.stringify(plan)}`);
      }
    }
  });
});
