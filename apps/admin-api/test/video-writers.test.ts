/**
 * Every place in admin-api that writes a video record moves the video's version in the index (content_ownership), which
 * ends what the lists keep of it. Each writer is the real one, with the env the Worker gives it (src/index.ts).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MessageType, syncOwnership } from '@al-ummah/shared-types';
import { indexedEnv } from '../src/index';
import { setCommentHidden } from '../src/lib/aiModeration';
import { applyAdminCategory } from '../src/lib/categorySuggestions';
import { applyContentModeration } from '../src/lib/contentModeration';
import { removeKidsMark } from '../src/lib/kidsChecks';
import { setVideoFormats } from '../src/lib/videoFormat';
import { sqliteD1 } from './d1-sqlite';
import { MemoryR2 } from './r2-fake';

const SEARCH = join(process.cwd(), '..', 'api-videos', 'migrations', 'search');

function searchD1() {
  const raw = new DatabaseSync(':memory:');
  for (const f of readdirSync(SEARCH).filter((x) => x.endsWith('.sql')).sort()) raw.exec(readFileSync(join(SEARCH, f), 'utf8'));
  /** SQL that D1 refuses */
  const down: RegExp[] = [];
  const exec = (sql: string, args: unknown[]) => {
    if (down.some((d) => d.test(sql))) throw new Error('D1 is busy');
    const stmt = raw.prepare(sql);
    const params = args.map((a) => (a === undefined ? null : typeof a === 'boolean' ? Number(a) : a)) as never[];
    if (/^\s*(SELECT|WITH)/i.test(sql) || /RETURNING/i.test(sql)) return { results: stmt.all(...params), success: true, meta: { changes: 0 } };
    return { results: [], success: true, meta: { changes: Number(stmt.run(...params).changes) } };
  };
  const statement = (sql: string, args: unknown[] = []): any => ({
    bind: (...next: unknown[]) => statement(sql, next),
    first: async () => exec(sql, args).results[0] ?? null,
    all: async () => exec(sql, args),
    run: async () => exec(sql, args),
    _exec: () => exec(sql, args),
  });
  return { raw, down, prepare: (sql: string) => statement(sql), batch: async (list: any[]) => list.map((s) => s._exec()) };
}

const RECORD = {
  id: 'v1', title: 'T', userId: 'u1', channelId: 'c1', isPublic: true, uploadStatus: 'ready', category: 'fiqh', madeForKids: true, duration: 42, width: 1080, height: 1920,
  dateCreated: '2026-12-01T00:00:00Z', comments: [{ id: 'k1', text: 'words' }],
};

async function setup() {
  const search = searchD1();
  const reports = sqliteD1();
  const videos = new MemoryR2();
  const messages: any[] = [];
  videos.set('v1', RECORD);
  await syncOwnership(search as never, 'video', 'v1', RECORD, 1, 1);
  await reports.prepare("INSERT INTO moderation_signals (id, subject_type, subject_id, parent_id, surface, models, prompt_version, decision, priority, review_status, created_at) VALUES ('s1', 'comment', 'k1', 'v1', 'video_comment', 'm', 'p', 'would_flag', 1, 'pending', 'x')").run();
  const env = indexedEnv({ videos, SEARCH_DB: search, REPORTS_DB: reports, queue: { async send(m: unknown) { messages.push(m); } } }) as any;
  const row = () => ({ ...(search.raw.prepare("SELECT source_version AS version, category, is_hidden AS hidden, is_short AS short FROM content_ownership WHERE kind = 'video' AND id = 'v1'").get() as object) }) as Record<string, unknown>;
  const document = () => search.raw.prepare("SELECT source_version AS version FROM search_videos WHERE id = 'v1'").get()?.version;
  /** When the record was last stored, as R2 says it */
  const stored = async () => ((await videos.get('v1')) as unknown as { uploaded: Date }).uploaded.getTime();
  const repairs = () => search.raw.prepare('SELECT entity, id FROM index_repairs').all().map((r) => ({ ...r }));
  return { env, search, reports, videos, messages, row, document, stored, repairs };
}
type World = Awaited<ReturnType<typeof setup>>;

const hide = ({ env }: World, hidden = true) => setCommentHidden(env.REPORTS_DB, env.videos, 's1', hidden, 'mod');
const WRITERS: Record<string, (w: World) => Promise<unknown>> = {
  'a comment hidden by staff': (w) => hide(w),
  'a comment shown again': async (w) => { await hide(w); return hide(w, false); },
  'a category set by an admin': ({ env }) => applyAdminCategory({ db: env.SEARCH_DB, reports: env.REPORTS_DB, videos: env.videos }, ['v1'], { kind: 'set', category: 'ramadan' }, 'admin'),
  'the made-for-kids mark taken off': ({ env }) => removeKidsMark({ db: env.SEARCH_DB, reports: env.REPORTS_DB, videos: env.videos } as never, 'v1', 'admin'),
  'Short or video, chosen by an admin': ({ env }) => setVideoFormats(env.videos, async () => undefined, ['v1'], 'video', 'admin'),
  'a warning put on the video': ({ env }) => applyContentModeration(env.videos, 'v1', 'warning', { moderatorId: 'mod' }),
  'the video taken down': ({ env }) => applyContentModeration(env.videos, 'v1', 'removed', { moderatorId: 'mod' }),
};

describe('a video written by admin-api has its new version in the index', () => {
  for (const [name, write] of Object.entries(WRITERS)) {
    it(name, async () => {
      const w = await setup();
      const before = w.videos.puts;
      await write(w);
      assert.ok(w.videos.puts > before, 'the record was written');
      assert.equal(w.row().version, await w.stored());
      assert.equal(w.document(), name === 'the video taken down' ? undefined : await w.stored(), 'the search document too: Home reads the record while they differ');
    });
  }

  it('and what the row says of it: category, kind, hidden', async () => {
    const w = await setup();
    assert.deepEqual([w.row().category, w.row().short, w.row().hidden], ['fiqh', 1, 0]);
    for (const name of ['a category set by an admin', 'Short or video, chosen by an admin', 'the video taken down']) await WRITERS[name]!(w);
    assert.deepEqual([w.row().category, w.row().short, w.row().hidden], ['ramadan', 0, 1]);
  });

  it('a write that changes nothing, or is refused, leaves the row', async () => {
    const w = await setup();
    await hide(w, false);
    assert.equal(await w.env.videos.put('v1', '{}', { onlyIf: { etagMatches: 'old' } }), null);
    await w.env.videos.put('index:recent-videos', '{}');
    await w.env.videos.put('likes/v1', '{}');
    assert.equal(w.row().version, 1);
    assert.equal(w.search.raw.prepare('SELECT COUNT(*) AS n FROM content_ownership').get()!.n, 1);
  });

  it('a deleted record takes its row with it', async () => {
    const w = await setup();
    await w.env.videos.delete('v1');
    assert.deepEqual(w.row(), {});
  });
});

describe('the index cannot be written', () => {
  it('the write stands, and the video waits for the repair job', async () => {
    const w = await setup();
    w.search.down.push(/INSERT INTO content_ownership/);
    assert.deepEqual(await hide(w), { ok: true, changed: true });
    assert.equal(w.videos.read('v1').comments[0].status, 'held');
    assert.deepEqual(w.repairs(), [{ entity: 'video', id: 'v1' }]);
    assert.equal(w.messages.length, 0);
  });

  it('the search document alone: the video waits for the repair job', async () => {
    const w = await setup();
    w.search.down.push(/INTO search_videos/);
    await hide(w);
    assert.equal(w.row().version, await w.stored());
    assert.deepEqual(w.repairs(), [{ entity: 'video', id: 'v1' }]);
    assert.equal(w.messages.length, 0);
  });

  it('whoever asked is gone: the row still follows the write', async () => {
    const w = await setup();
    const kept: Promise<unknown>[] = [];
    const env = indexedEnv({ videos: w.videos, SEARCH_DB: w.search }, { waitUntil: (work) => void kept.push(work) }) as any;
    void env.videos.put('v1', JSON.stringify({ ...RECORD, title: 'Renamed' }));
    assert.equal(kept.length, 1, 'handed over before anything was waited for');
    await Promise.all(kept);
    assert.equal(w.row().version, await w.stored());
    void env.videos.delete('v1');
    await Promise.all(kept);
    assert.deepEqual(w.row(), {});
  });

  it('nor the repair: the processor is told to read it, however long the record is', async () => {
    const w = await setup();
    w.search.down.push(/INSERT INTO (content_ownership|index_repairs)/);
    await hide(w);
    assert.deepEqual(w.messages.map((m) => [m.type, m.payload]), [[MessageType.SearchIndexSync, { entity: 'video', readKey: 'v1', version: await w.stored() }]]);
  });
});
