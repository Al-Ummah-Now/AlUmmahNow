/** The new-video notice of a video with collaborators, and the note of a takedown (AUN-958, R15, R24, R27). */
import { join } from 'path';
import { createLogger } from '@al-ummah/logger';
import { blockersOfQuery, creditedWhenPublishedQuery, forgetFeatureSwitches } from '@al-ummah/shared-types';
import { MessageProcessor } from '../messageProcessor';
import { FANOUT_PAGE } from '../lib/notifications-store';
import { AlUmmahMessage, MessageType, QueueEnvironment } from '../types';
import { createSqliteD1 } from './sqlite-d1';

const SEARCH = join(__dirname, '../../../api-videos/migrations/search');
const OUT = 1_000_000;

function setup(options: { on?: boolean } = {}) {
  forgetFeatureSwitches();
  const db = createSqliteD1();
  const search = createSqliteD1(SEARCH);
  search.raw.prepare("INSERT INTO feature_switches (key, enabled, version, updated_by, updated_at) VALUES ('collaborations', ?, 1, 'admin', 'now')").run(options.on === false ? 0 : 1);
  const names: Record<string, object> = { a: { name: 'Alif', nameLocalized: { ar: 'ألف' } }, b: { name: 'Bayan', nameLocalized: { ar: 'بيان' } }, c: { name: 'Circle' }, d: { name: 'Dar' } };
  for (const [id, name] of Object.entries(names)) search.raw.prepare('INSERT INTO search_channels (id, payload, visible) VALUES (?, ?, 1)').run(id, JSON.stringify({ id, ...name }));
  const credit = (channel: string, extra: { state?: string; at?: number; position?: number } = {}) =>
    search.raw.prepare("INSERT INTO collaborations (id, item_kind, item_id, owner_channel_id, channel_id, state, position, invited_by, invited_at, expires_at, answered_at) VALUES (?, 'video', 'v1', 'a', ?, ?, ?, 'o', 1, 9e15, ?)").run(`k-${channel}`, channel, extra.state ?? 'accepted', extra.position ?? 0, extra.at ?? OUT - 1);
  const follow = (channel: string, ...users: string[]) => users.forEach((u) => db.raw.prepare("INSERT INTO channel_subscribers (channel_id, user_id, bell, created_at, updated_at) VALUES (?, ?, 'all', 0, 0)").run(channel, u));
  const block = (user: string, channel: string) => search.raw.prepare("INSERT INTO viewer_blocks (user_id, kind, target_id, created_at) VALUES (?, 'channel', ?, 'x')").run(user, channel);

  const queued: AlUmmahMessage[] = [];
  const social: AlUmmahMessage[] = [];
  const pushed: string[] = [];
  let failing = 0;
  const env = {
    MESSAGE_QUEUE: {
      send: async (m: AlUmmahMessage) => void (m.type === MessageType.SocialEvent ? social : queued).push(m),
      sendBatch: async (batch: Array<{ body: AlUmmahMessage }>) => {
        if (failing > 0) { failing--; throw new Error('queue unavailable'); }
        for (const { body } of batch) for (const r of (body.payload as { recipients: Array<{ userId: string }> }).recipients) pushed.push(r.userId);
      },
    },
    MESSAGES_BUCKET: { put: jest.fn(), get: jest.fn().mockResolvedValue(null), list: jest.fn() },
    REPORTS_DB: { prepare: () => ({ bind: () => ({ run: async () => ({}) }) }), batch: async () => [] },
    NOTIFICATIONS_DB: db,
    SEARCH_DB: search,
    ENVIRONMENT: 'test',
    LOG_LEVEL: 'error',
  } as unknown as QueueEnvironment;
  const processor = new MessageProcessor(createLogger('credited-test', { logLevel: 'error' }));
  const once = async (m: AlUmmahMessage) => (await processor.processMessage(m, env)).success;
  const deliver = async (m: AlUmmahMessage) => {
    for (let attempt = 0; attempt < 4; attempt++) if (await once(m)) return;
    throw new Error(`message ${m.id} dead-lettered`);
  };
  /** The whole chain, one message at a time; `each` sees every message before it is delivered. */
  const run = async (m: AlUmmahMessage = video(), each: (m: AlUmmahMessage) => void = () => {}) => {
    let count = 1;
    await deliver(m);
    while (queued.length) {
      expect(queued).toHaveLength(1); // never two parts at once
      const next = queued.shift()!;
      each(next);
      await deliver(next);
      count++;
    }
    return count;
  };
  const stored = () => db.raw.prepare("SELECT user_id FROM notifications WHERE dedupe_key = 'video:v1' ORDER BY user_id").all().map((r) => String(r.user_id));
  const params = () => JSON.parse(String(db.raw.prepare('SELECT params_json FROM notifications LIMIT 1').get()?.params_json));
  return { db, search, env, credit, follow, block, queued, social, pushed, once, deliver, run, stored, params, fail: (n: number) => { failing = n; } };
}

const video = (extra: Record<string, unknown> = {}): AlUmmahMessage => ({
  id: 'm1',
  type: MessageType.NotificationFanout,
  timestamp: OUT,
  payload: { kind: 'new_video', channelId: 'a', entityId: 'v1', isHighlight: true, actorUserId: 'owner', actionUrl: '/video/v1', params: { channelName: 'Alif', channelName_ar: 'ألف', videoTitle: 'Patience' }, ...extra },
});

describe('a new video with collaborators', () => {
  const originalFetch = global.fetch;
  beforeEach(() => { global.fetch = (async () => ({ ok: true, status: 200 })) as never; });
  afterEach(() => { global.fetch = originalFetch; });

  it('reaches the subscribers of every channel, each person once, and social once', async () => {
    const t = setup();
    t.credit('c', { position: 1 });
    t.credit('b');
    t.follow('a', 'all-three', 'ann', 'owner');
    t.follow('b', 'all-three', 'ben', 'owner');
    t.follow('c', 'all-three', 'cem');
    const turns: unknown[] = [];
    expect(await t.run(video(), (m) => turns.push((m.payload as { credited: unknown }).credited))).toBe(3);
    expect(turns).toEqual([{ channels: ['b', 'c'], turn: 1 }, { channels: ['b', 'c'], turn: 2 }]);
    expect(t.stored()).toEqual(['all-three', 'ann', 'ben', 'cem']);
    expect(t.pushed.sort()).toEqual(['all-three', 'ann', 'ben', 'cem']);
    expect(t.social).toHaveLength(1);
  });

  it('names the channels in both languages', async () => {
    const two = setup();
    two.credit('b');
    two.follow('b', 'ben');
    await two.run();
    expect(two.params()).toEqual({ channelName: 'Alif and Bayan', channelName_en: 'Alif and Bayan', channelName_ar: 'ألف وبيان', videoTitle: 'Patience' });
    const more = setup();
    ['b', 'c', 'd'].forEach((id) => more.credit(id));
    more.follow('a', 'ann');
    await more.run();
    expect(more.params()).toMatchObject({ channelName_en: 'Alif and 3 more', channelName_ar: 'ألف و٣ قنوات أخرى' });
  });

  it('only channels that had accepted when it came out, and that people can see', async () => {
    const t = setup();
    t.credit('b', { at: OUT + 1 });
    t.credit('c', { state: 'waiting' });
    t.credit('d');
    t.search.raw.exec("UPDATE search_channels SET visible = 0 WHERE id = 'd'");
    t.follow('a', 'ann');
    for (const id of ['b', 'c', 'd']) t.follow(id, `of-${id}`);
    expect(await t.run()).toBe(1);
    expect(t.stored()).toEqual(['ann']);
    expect(t.params().channelName).toBe('Alif');
  });

  it('skips people who blocked the owner or any credited channel, whichever they follow', async () => {
    const t = setup();
    t.credit('b');
    t.credit('c');
    t.follow('a', 'ann', 'no-b', 'no-c');
    t.follow('b', 'ben', 'no-a', 'no-c');
    t.block('no-a', 'a');
    t.block('no-b', 'b');
    t.block('no-c', 'c');
    t.block('ann', 'elsewhere');
    await t.run();
    expect(t.stored()).toEqual(['ann', 'ben']);
  });

  it('page after page: the next channel starts once the last page has pushed, whatever fails on the way', async () => {
    const t = setup();
    t.credit('b');
    const users = Array.from({ length: FANOUT_PAGE + 5 }, (_, i) => `u${String(i).padStart(5, '0')}`);
    t.follow('a', ...users);
    t.follow('b', ...users.slice(0, 10), 'ben');
    t.fail(3);
    expect(await t.run()).toBe(3);
    expect(t.stored()).toHaveLength(users.length + 1);
    expect(t.pushed).toHaveLength(users.length + 1); // nobody twice
    // Every part delivered once more: nothing new
    await t.run();
    expect(t.pushed).toHaveLength(users.length + 1);
  });

  it('is tried again, before anything went out, when the credits or the blocks can’t be read', async () => {
    const t = setup();
    t.credit('b');
    t.follow('a', 'ann');
    t.search.raw.exec('ALTER TABLE collaborations RENAME TO away');
    expect(await t.once(video())).toBe(false);
    expect([t.stored(), t.social.length]).toEqual([[], 0]);
    t.search.raw.exec('ALTER TABLE away RENAME TO collaborations; ALTER TABLE viewer_blocks RENAME TO away');
    expect(await t.once(video())).toBe(false);
    expect(t.stored()).toEqual([]);
    t.search.raw.exec('ALTER TABLE away RENAME TO viewer_blocks');
    await t.run();
    expect(t.stored()).toEqual(['ann']);
  });

  it('switch off: the owner’s subscribers as before; switched off on the way, the chain ends', async () => {
    const off = setup({ on: false });
    off.credit('b');
    off.follow('a', 'ann', 'no-b');
    off.follow('b', 'ben');
    off.block('no-b', 'b');
    expect(await off.run()).toBe(1);
    expect([off.stored(), off.params().channelName]).toEqual([['ann', 'no-b'], 'Alif']);

    const t = setup();
    t.credit('b');
    t.follow('a', 'ann');
    t.follow('b', 'ben');
    await t.run(video(), () => { forgetFeatureSwitches(); t.search.raw.exec('UPDATE feature_switches SET enabled = 0'); });
    expect(t.stored()).toEqual(['ann']);
  });

  it('without a queue goes through every channel in one go', async () => {
    const t = setup();
    t.credit('b');
    t.follow('a', 'ann');
    t.follow('b', 'ben');
    (t.env as { MESSAGE_QUEUE?: unknown }).MESSAGE_QUEUE = undefined;
    await t.deliver(video());
    expect(t.stored()).toEqual(['ann', 'ben']);
  });

  it('reads both by index: the credits of one video, and one seek per blocked channel', () => {
    const { search } = setup();
    const plan = (q: { sql: string; params: unknown[] }) => search.raw.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...q.params).map((r) => String(r.detail));
    const credits = plan(creditedWhenPublishedQuery('v1', OUT));
    expect(credits.filter((d) => d.startsWith('SCAN'))).toEqual([]);
    expect(credits[0]).toMatch(/SEARCH k USING .*item_kind=\? AND item_id=\?/);
    expect(plan(blockersOfQuery(['a'], '', 'z')).find((d) => d.includes(' b '))).toMatch(/idx_viewer_blocks_target \(kind=\? AND target_id=\? AND user_id>\? AND user_id<\?\)/);
  });
});

describe('a decision that takes a video down', () => {
  const report = (reportId: string, extra: Record<string, unknown> = {}): AlUmmahMessage => ({ id: reportId, type: MessageType.ReportResolve, timestamp: OUT, payload: { reportId, entityType: 'video', entityId: 'v1', moderatorId: 'mod', action: 'removed', status: 'resolved', takenDownAt: '2026-12-01T00:00:00.000Z', ...extra } });
  const notes = (t: ReturnType<typeof setup>) => t.search.raw.prepare("SELECT collaboration_id, actor_id, at FROM collaboration_events WHERE event = 'taken_down' ORDER BY id").all().map((r) => ({ ...r }));

  it('is noted once for each credited channel, however many reports it closed', async () => {
    const t = setup();
    t.credit('b');
    t.credit('c', { state: 'waiting' });
    for (const id of ['r1', 'r2', 'r2']) await t.deliver(report(id));
    expect(notes(t)).toEqual([{ collaboration_id: 'k-b', actor_id: 'mod', at: Date.parse('2026-12-01T00:00:00.000Z') }]);
    // Shown again and taken down again
    await t.deliver(report('r3', { takenDownAt: '2026-12-05T00:00:00.000Z' }));
    expect(notes(t)).toHaveLength(2);
  });

  it('not for a decision that hides nothing, another item, or with the switch off; tried again when it can’t be written', async () => {
    const t = setup();
    t.credit('b');
    await t.deliver(report('r1', { takenDownAt: undefined, action: 'warning' }));
    await t.deliver(report('r2', { entityType: 'channel' }));
    expect(notes(t)).toEqual([]);
    t.search.raw.exec('ALTER TABLE collaboration_events RENAME TO away');
    expect(await t.once(report('r3'))).toBe(false);
    const off = setup({ on: false });
    off.credit('b');
    await off.deliver(report('r1'));
    expect(notes(off)).toEqual([]);
  });
});
