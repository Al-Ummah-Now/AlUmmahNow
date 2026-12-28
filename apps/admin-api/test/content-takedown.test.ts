/**
 * Lists and totals of channels and videos while a takedown is about some of them: everyone but a super admin gets the
 * rows and the totals of the rest, on every page and with every filter.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Hono } from 'hono';
import contentRouter from '../src/routers/content.router';
import { sqliteD1 } from './d1-sqlite';

const channels = ['ch_1', 'ch_2', 'ch_3'].map((id) => ({ id, name: `Name of ${id}`, ownerId: 'usr_1' }));
const videos = ['v_1', 'v_2', 'v_3', 'v_4'].map((id) => ({ id, title: `Title of ${id}`, ownerId: id === 'v_4' ? 'usr_2' : 'usr_1' }));

/** api-videos: filters by owner and ids and cuts pages, as its lists do. */
function setup() {
  const db = sqliteD1();
  const asked: string[] = [];
  const list = (rows: { id: string; ownerId: string }[], query: URLSearchParams) => {
    const ids = query.get('ids') ? query.get('ids')!.split(',').map((id) => id.trim()).filter(Boolean) : undefined;
    const found = rows.filter((r) => (!ids || ids.includes(r.id)) && (!query.get('ownerId') || r.ownerId === query.get('ownerId')));
    const [page, pageSize] = [Number(query.get('page') ?? 1), Number(query.get('pageSize') ?? 20)];
    return { items: found.slice((page - 1) * pageSize, page * pageSize), total: found.length, page, pageSize, indexComplete: true };
  };
  const answer = (path: string, query: URLSearchParams): unknown => {
    if (path === '/channels') return list(channels, query);
    if (path === '/videos') return list(videos, query);
    if (path.endsWith('/collaborations')) return { cursor: null, items: [['k1', 'video', 'v_1', 'ch_1', 'ch_3'], ['k2', 'stream', 's_1', 'ch_1', 'ch_3'], ['k3', 'video', 'v_3', 'ch_2', 'ch_3'], ['k4', 'video', 'v_3', 'ch_1', 'ch_3']].map(([id, kind, item, owner, guest]) => ({ id, item: { kind, id: item, title: 't' }, ownerChannel: { id: owner, name: 'o' }, channel: { id: guest, name: 'g' } })) };
    if (path.endsWith('/remove')) return { id: 'k', channel: { id: 'ch_3', name: 'g' } };
    if (path === '/users/usr_1') return { id: 'usr_1', displayName: 'A', channels, counts: { videos: 3, playlists: 0, watchHistory: 0, subscriptions: 0, comments: 0 } };
    return { items: [] };
  };
  const fetcher = {
    async fetch(input: string) {
      const url = new URL(input);
      const path = url.pathname.replace('/internal/admin', '');
      asked.push(`${path}${url.search}`);
      return Response.json({ success: true, result: answer(path, url.searchParams) });
    },
  };
  const underCase = (type: string, id: string, status = 'contained') =>
    db
      .prepare("INSERT INTO csam_cases (id, matched_url, url_key, source, status, detected_at, created_by, created_at, updated_at, item_type, item_id) VALUES (?, 'u', ?, 'paste', ?, 'x', 'a', 'x', 'x', ?, ?)")
      .bind(`case-${id}`, id, status, type, id)
      .run();
  const request = (path: string, role: string, init: RequestInit = {}) => {
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('auth' as never, { userId: 'admin-1', roles: [role] } as never);
      await next();
    });
    app.route('/api/content', contentRouter);
    return app.request(`/api/content${path}`, init, { REPORTS_DB: db, VIDEOS: fetcher, INTERNAL_API_KEY: 'k' } as never);
  };
  const get = async <T>(path: string, role: string): Promise<T> => {
    const res = await request(path, role);
    assert.equal(res.status, 200, path);
    return ((await res.json()) as { result: T }).result;
  };
  const post = (path: string, role: string, json: unknown) => request(path, role, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(json) });
  const audited = async () => (await db.prepare("SELECT COUNT(*) AS n FROM site_settings_log").first<{ n: number }>())!.n;
  return { get, post, underCase, asked, audited };
}

type Page = { items: { id: string }[]; total: number };
const ids = (page: Page) => page.items.map((i) => i.id);

describe('channels and videos under a takedown', () => {
  it('leave the rows and the totals of everyone but super admins', async () => {
    const { get, underCase } = setup();
    await underCase('channel', 'ch_2');
    await underCase('video', 'v_1');
    for (const role of ['admin', 'moderator']) {
      const found = await get<Page>('/channels', role);
      assert.deepEqual([ids(found), found.total], [['ch_1', 'ch_3'], 2], role);
      const page = await get<Page>('/videos', role);
      assert.deepEqual([ids(page), page.total], [['v_2', 'v_3', 'v_4'], 3], role);
    }
    const all = await get<Page>('/channels', 'super_admin');
    assert.deepEqual([ids(all), all.total], [['ch_1', 'ch_2', 'ch_3'], 3]);
  });

  it('the total is the same on a page that shows none of them, and follows the filters', async () => {
    const { get, underCase } = setup();
    await underCase('video', 'v_1');
    const second = await get<Page>('/videos?page=2&pageSize=2', 'admin');
    assert.deepEqual([ids(second), second.total], [['v_3', 'v_4'], 3]);
    const others = await get<Page>('/videos?ownerId=usr_2', 'admin');
    assert.deepEqual([ids(others), others.total], [['v_4'], 1]);
    assert.equal((await get<Page>('/videos?ownerId=usr_1', 'admin')).total, 2);
    for (const [asked, total] of [['', 3], ['v_1', 0], ['%20v_1%20,v_2', 1], [',', 0]] as const) {
      const some = await get<Page>(`/videos?ids=${asked}`, 'admin');
      assert.deepEqual([some.items.length, some.total], [total, total], `ids=${asked}`);
    }
  });

  it('a person’s page names and counts the rest only', async () => {
    const { get, underCase } = setup();
    await underCase('channel', 'ch_3');
    await underCase('video', 'v_2');
    type Person = { channels: { id: string }[]; counts: { videos: number } };
    for (const role of ['admin', 'moderator']) {
      const person = await get<Person>('/users/usr_1', role);
      assert.deepEqual([person.channels.map((c) => c.id), person.counts.videos], [['ch_1', 'ch_2'], 2], role);
    }
    const whole = await get<Person>('/users/usr_1', 'super_admin');
    assert.deepEqual([whole.channels.length, whole.counts.videos], [3, 3]);
  });

  it('leave the lists of collaborations, whether the video, the recording or the other channel is under it', async () => {
    const { get, underCase } = setup();
    await underCase('video', 'v_1');
    await underCase('livestream', 's_1');
    await underCase('channel', 'ch_2');
    for (const path of ['/channels/ch_3/collaborations', '/videos/v_3/collaborations']) {
      assert.deepEqual(ids(await get<Page>(path, 'admin')), ['k4']);
      assert.equal(ids(await get<Page>(path, 'super_admin')).length, 4);
    }
  });

  it('ending a collaboration is refused before anything is changed or recorded, whether the item or a channel it names is under it', async () => {
    const { post, underCase, asked, audited } = setup();
    await underCase('video', 'v_1');
    await underCase('livestream', 's_1');
    await underCase('channel', 'ch_2');
    const reason = { reason: 'The channel did not take part' };
    for (const path of ['/videos/v_1/collaborations/k1/remove', '/live/streams/s_1/collaborations/k2/remove', '/videos/v_3/collaborations/k3/remove', '/live/streams/s_9/collaborations/k3/remove']) {
      const res = await post(path, 'admin', reason);
      assert.deepEqual([res.status, ((await res.json()) as { code: string }).code], [403, 'forbidden'], path);
    }
    assert.deepEqual([asked.filter((path) => path.endsWith('/remove')), await audited()], [[], 0]);
    assert.equal((await post('/videos/v_3/collaborations/k4/remove', 'admin', reason)).status, 200);
    const before = asked.length;
    assert.equal((await post('/videos/v_3/collaborations/k3/remove', 'super_admin', reason)).status, 200);
    assert.deepEqual([asked.slice(before), await audited()], [['/videos/v_3/collaborations/k3/remove'], 2], 'super admins act on it, and nothing more is read');
  });

  it('a channel comes back once its case is closed, and without cases nothing is asked twice', async () => {
    const { get, underCase, asked } = setup();
    await underCase('channel', 'ch_2', 'closed');
    assert.equal((await get<Page>('/channels', 'moderator')).total, 3);
    assert.deepEqual(asked, ['/channels']);
  });
});
