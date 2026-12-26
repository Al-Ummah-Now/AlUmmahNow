/**
 * The same thing is not asked twice (docs/specs/AI-MODERATION.md §6): the scan against the real D1 schema with a
 * mocked Workers AI binding.
 */
import { createLogger } from '@al-ummah/logger';
import { DEFAULT_MODERATION_POLICIES, MODERATION_EXTENSION_CATEGORIES, type ModerationScanPayload } from '@al-ummah/shared-types';
import { textHash } from '../moderation/answers';
import { handleModerationScan } from '../moderation/consumer';
import { eraseUserModerationData } from '../moderation/store';
import { firstAnswer, isFirstLook, isSecondLook, secondAnswer } from './text-check-answers';
import { createSqliteD1, REPORTS_MIGRATIONS_DIR } from './sqlite-d1';

const logger = createLogger('processor-test', { logLevel: 'error' });
const NOW = Date.parse('2026-11-08T12:00:00Z');
const TEXT = 'You people never answer anyone, what a joke of a channel';
type Db = ReturnType<typeof createSqliteD1>;

function setup(scores: Record<string, number>, opts: { guard?: string; policies?: unknown } = {}) {
  const db = createSqliteD1(REPORTS_MIGRATIONS_DIR);
  const set = (key: string, value: unknown) => db.raw.prepare('INSERT INTO moderation_config (key, value, updated_at) VALUES (?, ?, ?)').run(key, JSON.stringify(value), 'now');
  set('enabled', true);
  set('extensions_enabled', true);
  if (opts.policies) set('policies', opts.policies);
  const current = { scores, guard: opts.guard ?? 'safe' };
  const env = {
    REPORTS_DB: db,
    AI_MODERATION_ENABLED: 'true',
    MESSAGE_QUEUE: { send: jest.fn(async () => undefined) },
    AI: {
      run: jest.fn(async (model: string, input?: unknown) =>
        isSecondLook(input) ? { response: secondAnswer(input) }
          : isFirstLook(input) ? { response: firstAnswer(current.scores) }
          : model === '@cf/meta/llama-guard-3-8b'
          ? { response: current.guard }
          : { response: JSON.stringify({ scores: { ...Object.fromEntries(MODERATION_EXTENSION_CATEGORIES.map((c) => [c, 0])), ...current.scores } }) }
      ),
    },
  };
  let minute = 0;
  const scan = (text = TEXT, extra: Partial<ModerationScanPayload> = {}) =>
    handleModerationScan(
      { surface: 'video_comment', subjectId: 'c-1', parentId: 'v-1', authorId: 'u-1', event: 'edit', text, timestamp: new Date(NOW).toISOString(), ...extra },
      env as never,
      logger,
      { lastAttempt: true, now: NOW + minute++ * 60_000 }
    );
  return { db, env, scan, current };
}

let clock = 0;
const at = () => new Date(NOW + 3_600_000 + clock++ * 1000).toISOString();
function answer(db: Db, id: string, verdict: 'agree' | 'disagree') {
  const when = at();
  db.raw
    .prepare('UPDATE moderation_signals SET review_status = ?, reviewed_at = ?, handled_action = ?, handled_at = ? WHERE id = ?')
    .run(verdict === 'agree' ? 'agreed' : 'disagreed', when, verdict, when, id);
}
const act = (db: Db, id: string, action: string, missed: string | null = null) =>
  db.raw.prepare('UPDATE moderation_signals SET handled_action = ?, handled_at = ?, missed_category = COALESCE(?, missed_category) WHERE id = ?').run(action, at(), missed, id);
/** Hide or restore as admin-api records it: the row's last action, and a line in the log */
function setHidden(db: Db, id: string, action: 'hide' | 'restore', actor = 'user') {
  act(db, id, action);
  db.raw
    .prepare("INSERT INTO moderation_actions (id, signal_id, subject_type, subject_id, action, actor_type, created_at) VALUES (?, ?, 'comment', 'c-1', ?, ?, ?)")
    .run(`a-${clock}`, id, action, actor, at());
}
/** What the AI missed, as admin-api records it */
const markMissed = (db: Db, id: string, category: string) => {
  act(db, id, 'missed', category);
  db.raw.prepare('UPDATE moderation_signals SET reviewed_at = handled_at WHERE id = ?').run(id);
};
const row = (db: Db, id: string) => db.raw.prepare('SELECT * FROM moderation_signals WHERE id = ?').get(id) as Record<string, unknown>;

describe('a text a person already called fine', () => {
  it('is not flagged again when it is checked again unchanged, and names the check that was answered', async () => {
    const { db, scan } = setup({ harassment: 0.9 });
    const first = await scan();
    expect(first.decision).toBe('would_flag');
    answer(db, first.signalId!, 'disagree');

    const again = await scan(`  ${TEXT}  `);
    expect(again.decision).toBe('none');
    expect(row(db, again.signalId!)).toMatchObject({ decision: 'none', review_status: 'n/a', answered_by_signal: first.signalId, top_category: 'harassment', top_score: 0.9, priority: 0 });
  });

  it('is asked afresh while nobody answered, when a person agreed, and when the text changed', async () => {
    const { db, scan } = setup({ harassment: 0.9 });
    const first = await scan();
    expect((await scan()).decision).toBe('would_flag');
    answer(db, first.signalId!, 'agree');
    expect((await scan()).decision).toBe('would_flag');
    answer(db, first.signalId!, 'disagree');
    expect((await scan(`${TEXT}!!! idiots`)).decision).toBe('would_flag');
  });

  it('is asked on another item with the same text', async () => {
    const { db, scan } = setup({ harassment: 0.9 });
    answer(db, (await scan()).signalId!, 'disagree');
    expect((await scan(TEXT, { subjectId: 'c-2' })).decision).toBe('would_flag');
    expect((await scan(TEXT, { surface: 'post_comment' })).decision).toBe('would_flag');
  });

  it('is asked for another reason that is over its own limit', async () => {
    const { db, scan, current } = setup({ harassment: 0.9 });
    answer(db, (await scan()).signalId!, 'disagree');
    current.scores = { harassment: 0.9, spam: 0.95 };
    const again = await scan();
    expect(again.decision).toBe('would_hide');
    expect(row(db, again.signalId!)).toMatchObject({ top_category: 'spam', answered_by_signal: null, review_status: 'pending' });
  });

  it('what must not get through is left out only when it was answered by itself and under the rules in force', async () => {
    for (const [change, decision] of [['', 'none'], ['review_bulk = 1', 'would_flag'], ["prompt_version = 'mod-v1'", 'would_flag']] as const) {
      const { db, scan } = setup({ violent_extremism: 0.9 });
      const { signalId } = await scan();
      answer(db, signalId!, 'disagree');
      if (change) db.raw.exec(`UPDATE moderation_signals SET ${change}`);
      expect((await scan()).decision).toBe(decision);
    }
  });

  it('goes by the latest answer for the category', async () => {
    const { db, scan } = setup({ harassment: 0.9 });
    const first = await scan();
    const second = await scan();
    answer(db, first.signalId!, 'disagree');
    answer(db, second.signalId!, 'agree');
    expect((await scan()).decision).toBe('would_flag');
    answer(db, first.signalId!, 'disagree');
    expect((await scan()).decision).toBe('none');
  });

  it('is asked again once a person hid it or said that the AI missed something in it', async () => {
    const { db, scan } = setup({ harassment: 0.9 });
    const first = await scan();
    answer(db, first.signalId!, 'disagree');
    const passed = await scan();
    act(db, passed.signalId!, 'missed', 'sectarian_hate');
    expect((await scan()).decision).toBe('would_flag');
    act(db, passed.signalId!, 'restore');
    expect((await scan()).decision).toBe('would_flag');

    const other = setup({ harassment: 0.9 });
    const hidden = await other.scan();
    answer(other.db, hidden.signalId!, 'disagree');
    setHidden(other.db, hidden.signalId!, 'hide');
    expect((await other.scan()).decision).toBe('would_flag');
    setHidden(other.db, hidden.signalId!, 'restore');
    expect((await other.scan()).decision).toBe('none');
  });

  it('stays asked about while a person keeps it hidden, also when they then said that the AI was wrong', async () => {
    const { db, scan } = setup({ harassment: 0.9 });
    const first = await scan();
    setHidden(db, first.signalId!, 'hide');
    answer(db, first.signalId!, 'disagree');
    expect(row(db, first.signalId!).handled_action).toBe('disagree');
    expect((await scan()).decision).toBe('would_flag');
  });

  it('a hide and restore of an older check changes nothing about which answer is the latest', async () => {
    // Wrong, then a later pass marked as missed: the item is asked about, also after the first one was hidden and shown again
    const { db, scan } = setup({ harassment: 0.9 });
    const first = await scan();
    answer(db, first.signalId!, 'disagree');
    markMissed(db, (await scan()).signalId!, 'sectarian_hate');
    setHidden(db, first.signalId!, 'hide');
    setHidden(db, first.signalId!, 'restore');
    expect((await scan()).decision).toBe('would_flag');

    // Two checks of one text: wrong about the first, right about the second, then the first one is shown again
    const other = setup({ harassment: 0.9 });
    const a = await other.scan();
    const b = await other.scan();
    answer(other.db, a.signalId!, 'disagree');
    answer(other.db, b.signalId!, 'agree');
    setHidden(other.db, a.signalId!, 'restore');
    expect((await other.scan()).decision).toBe('would_flag');
  });

  it('is asked although someone called a check wrong that had passed the text', async () => {
    const { db, scan, current } = setup({ harassment: 0.1 });
    current.scores = {};
    const passed = await scan();
    expect(passed.decision).toBe('none');
    db.raw.prepare("UPDATE moderation_signals SET top_category = 'harassment' WHERE id = ?").run(passed.signalId!);
    answer(db, passed.signalId!, 'disagree');
    current.scores = { harassment: 0.9 };
    expect((await scan()).decision).toBe('would_flag');
  });

  it('is not hidden by itself again', async () => {
    const { db, env, scan } = setup({ spam: 0.97 }, { policies: { spam: { ...DEFAULT_MODERATION_POLICIES.spam, mode: 'enforce' } } });
    const text = 'Follow my page for more https://example.com/page';
    const first = await scan(text);
    expect(first.decision).toBe('hide');
    expect(env.MESSAGE_QUEUE.send).toHaveBeenCalledTimes(1);
    answer(db, first.signalId!, 'disagree');
    expect((await scan(text)).decision).toBe('none');
    expect(env.MESSAGE_QUEUE.send).toHaveBeenCalledTimes(1);
  });

  it('is kept as passed in live chat too, where passed messages are otherwise not stored', async () => {
    const { db, scan } = setup({ harassment: 0.9 });
    const chat = { surface: 'live_chat' as const, subjectId: 'm-1', parentId: 's-1' };
    const first = await scan(TEXT, chat);
    answer(db, first.signalId!, 'disagree');
    const again = await scan(TEXT, chat);
    expect(again.decision).toBe('none');
    expect(row(db, again.signalId!)).toMatchObject({ answered_by_signal: first.signalId });
  });

  it('is not held in live chat again, while another reason still holds it', async () => {
    const enforced = { mode: 'enforce', action: 'flag', enabled: true };
    const { db, env, scan, current } = setup({ harassment: 0.9 }, { policies: { harassment: { ...enforced, threshold: 0.7 }, misinfo_health: { ...enforced, threshold: 0.7 } } });
    const holds: unknown[][] = [];
    Object.assign(env, { SEARCH_DB: { prepare: () => ({ bind: (...args: unknown[]) => ({ run: async () => (holds.push(args), { meta: { changes: 0 } }) }) }) } });
    const chat = { surface: 'live_chat' as const, subjectId: 'm-1', parentId: 's-1' };
    const first = await scan(TEXT, chat);
    expect(first.decision).toBe('flag');
    expect(holds).toHaveLength(1);
    answer(db, first.signalId!, 'disagree');
    expect((await scan(TEXT, chat)).decision).toBe('none');
    expect(holds).toHaveLength(1);
    // Close to its own limit: not flagged, and held where the creator chose the strict setting
    current.scores = { harassment: 0.9, misinfo_health: 0.6 };
    expect((await scan(TEXT, chat)).decision).toBe('none');
    expect(holds).toHaveLength(2);
  });

  it('is asked again when the earlier answers cannot be read', async () => {
    const { db, scan } = setup({ harassment: 0.9 });
    const first = await scan();
    answer(db, first.signalId!, 'disagree');
    db.raw.prepare("UPDATE moderation_signals SET categories_json = 'broken' WHERE id = ?").run(first.signalId!);
    expect((await scan()).decision).toBe('would_flag');
  });
});

describe('child safety, reports and items under a case', () => {
  it('child safety is always asked again, whatever was answered', async () => {
    const { db, scan } = setup({}, { guard: 'unsafe\nS4' });
    answer(db, (await scan()).signalId!, 'disagree');
    expect((await scan()).decision).toBe('would_flag');
  });

  it('an answer about another category does not let a text through that scores for child safety', async () => {
    const { db, scan, current } = setup({ harassment: 0.9 });
    answer(db, (await scan()).signalId!, 'disagree');
    current.guard = 'unsafe\nS4';
    const again = await scan();
    expect(row(db, again.signalId!)).toMatchObject({ decision: 'would_flag', top_category: 'S4' });
  });

  it.each([{ action: 'none' }, { enabled: false }])('also while child safety itself flags nothing (%o)', async (off) => {
    const { db, scan, current } = setup({ harassment: 0.9 }, { policies: { S4: off } });
    answer(db, (await scan()).signalId!, 'disagree');
    current.guard = 'unsafe\nS4';
    const again = await scan();
    expect(again.decision).toBe('would_flag');
    expect(row(db, again.signalId!)).toMatchObject({ top_category: 'harassment', answered_by_signal: null });
  });

  it('a text that once scored for child safety is asked again for every category', async () => {
    const { db, scan, current } = setup({ harassment: 0.9 }, { guard: 'unsafe\nS4' });
    answer(db, (await scan()).signalId!, 'disagree');
    current.guard = 'safe';
    const second = await scan();
    answer(db, second.signalId!, 'disagree');
    expect((await scan()).decision).toBe('would_flag');
  });

  it('a check that scored for child safety counts before anyone has answered it', async () => {
    const { db, scan, current } = setup({ harassment: 0.9 });
    answer(db, (await scan()).signalId!, 'disagree');
    current.guard = 'unsafe\nS4';
    const pending = await scan();
    expect(row(db, pending.signalId!)).toMatchObject({ top_category: 'S4', review_status: 'pending' });
    current.guard = 'safe';
    expect((await scan()).decision).toBe('would_flag');
  });

  const report = (db: Db, status: string, reason: string) =>
    db.raw
      .prepare("INSERT INTO reports (id, entity_type, entity_id, reason, reporter_id, status, created_at, updated_at) VALUES (?, 'comment', 'c-1', ?, 'u-7', ?, '2026-11-08T12:30:00Z', '2026-11-08T12:30:00Z')")
      .run(`r-${status}-${reason}`, reason, status);

  it.each([
    ['pending', 'spam', 'would_flag'],
    ['reviewing', 'spam', 'would_flag'],
    // Upheld: a person removed it
    ['resolved', 'spam', 'would_flag'],
    ['dismissed', 'spam', 'none'],
    ['dismissed', 'child_safety', 'would_flag'],
  ])('a %s report (%s) → %s', async (status, reason, decision) => {
    const { db, scan } = setup({ harassment: 0.9 });
    answer(db, (await scan()).signalId!, 'disagree');
    report(db, status, reason);
    expect((await scan()).decision).toBe(decision);
  });

  /** A line of the site's audit log, as admin-api writes it for Reports and Content */
  const audit = (db: Db, key: string, action: string) =>
    db.raw
      .prepare("INSERT INTO site_settings_log (id, key, new_value, actor_id, created_at) VALUES (?, ?, ?, 'u-9', ?)")
      .run(`l-${clock}`, `content:${key}`, JSON.stringify({ action, details: { soft: true } }), at());

  it.each([
    ['a comment hidden by Reports', { surface: 'video_comment', subjectId: 'c-1' }, 'comment:c-1', 'hide', 'restore'],
    ['a comment deleted from Content', { surface: 'video_comment', subjectId: 'c-1' }, 'comment:c-1', 'delete', 'restore'],
    ['a comment on a post', { surface: 'post_comment', subjectId: 'pc-1' }, 'comment:pc-1', 'delete', 'restore'],
    ['a post', { surface: 'community_post', subjectId: 'p-1' }, 'post:p-1', 'delete', 'restore'],
    ['a video deleted', { surface: 'video_metadata', subjectId: 'v-1' }, 'video:v-1', 'delete', 'restore'],
    ['a video unpublished', { surface: 'video_metadata', subjectId: 'v-1' }, 'video:v-1', 'unpublish', 'republish'],
  ] as const)('%s by a person, until it is shown again', async (_name, item, key, remove, show) => {
    const { db, scan } = setup({ harassment: 0.9 });
    answer(db, (await scan(TEXT, item)).signalId!, 'disagree');
    // Neither another item nor another kind of change counts
    audit(db, `${key}0`, remove);
    audit(db, key, 'edit');
    expect((await scan(TEXT, item)).decision).toBe('none');
    audit(db, key, remove);
    audit(db, key, 'edit');
    expect((await scan(TEXT, item)).decision).toBe('would_flag');
    audit(db, key, show);
    expect((await scan(TEXT, item)).decision).toBe('none');
  });

  it('a video that was unpublished and deleted: restoring it does not publish it', async () => {
    const { db, scan } = setup({ harassment: 0.9 });
    const item = { surface: 'video_metadata', subjectId: 'v-1' } as const;
    answer(db, (await scan(TEXT, item)).signalId!, 'disagree');
    for (const action of ['unpublish', 'delete', 'restore']) audit(db, 'video:v-1', action);
    expect((await scan(TEXT, item)).decision).toBe('would_flag');
    audit(db, 'video:v-1', 'republish');
    expect((await scan(TEXT, item)).decision).toBe('none');
  });

  it('the last of both logs counts', async () => {
    const { db, scan } = setup({ harassment: 0.9 });
    const { signalId } = await scan();
    answer(db, signalId!, 'disagree');
    audit(db, 'comment:c-1', 'delete');
    setHidden(db, signalId!, 'restore');
    expect((await scan()).decision).toBe('none');
    audit(db, 'comment:c-1', 'delete');
    expect((await scan()).decision).toBe('would_flag');
  });

  it.each([
    ['video', 'v-1', { surface: 'video_metadata', subjectId: 'v-1' }],
    ['post', 'ch-1/p-1', { surface: 'community_post', subjectId: 'p-1', channelId: 'ch-1' }],
  ] as const)('a %s that a reviewer rejected, until one approves it', async (type, subject, item) => {
    const { db, scan } = setup({ harassment: 0.9 });
    const review = (status: string) =>
      db.raw
        .prepare("INSERT INTO content_reviews (id, subject_type, subject_id, channel_id, owner_id, status, mode, timing, trigger, created_at, updated_at, decided_at, decided_by) VALUES (?, ?, ?, 'ch-1', 'u-1', ?, 'enforce', 'pre', 'upload', 'x', 'x', ?, 'u-9')")
        .run(`rev-${status}`, type, subject, status, at());
    answer(db, (await scan(TEXT, item)).signalId!, 'disagree');
    review('rejected');
    expect((await scan(TEXT, item)).decision).toBe('would_flag');
    review('approved');
    expect((await scan(TEXT, item)).decision).toBe('none');
  });

  // The database takes the hash off the answer, whichever version of admin-api opens the case or records the answer
  it.each(['added', 'mapped later', 'before the answer', 'about the video it is on'])('an item under a case (%s)', async (when) => {
    const { db, scan } = setup({ harassment: 0.9 });
    const [type, id] = when === 'about the video it is on' ? ['video', 'v-1'] : ['comment', 'c-1'];
    const add = (item: string | null) =>
      db.raw
        .prepare("INSERT INTO csam_cases (id, matched_url, url_key, source, status, item_type, item_id, detected_at, created_by, created_at, updated_at) VALUES ('case-1', 'u', 'k', 'paste', 'unmapped', ?, ?, 'x', 'a', 'x', 'x')")
        .run(item && type!, item);
    const first = await scan();
    const second = await scan(TEXT, { subjectId: 'c-2', parentId: 'v-2' });
    if (when === 'before the answer') add(id!);
    answer(db, first.signalId!, 'disagree');
    answer(db, second.signalId!, 'disagree');
    if (when === 'mapped later') {
      add(null);
      expect((await scan()).decision).toBe('none');
      db.raw.prepare('UPDATE csam_cases SET item_type = ?, item_id = ? WHERE id = ?').run(type!, id!, 'case-1');
    } else if (when !== 'before the answer') add(id!);
    expect((await scan()).decision).toBe('would_flag');
    expect((await scan(TEXT, { subjectId: 'c-2', parentId: 'v-2' })).decision).toBe('none');
  });
});

describe('what is kept', () => {
  it('a hash that differs per item, the text with a flag only, and nothing after erasure', async () => {
    const { db, scan, current } = setup({ harassment: 0.9 });
    const { signalId } = await scan();
    const stored = row(db, signalId!);
    expect(stored.text_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored.checked_text).toBe(TEXT);
    current.scores = {};
    current.scores = {};
    const passed = await scan('Thank you for this', { subjectId: 'c-3' });
    expect(row(db, passed.signalId!)).toMatchObject({ decision: 'none', checked_text: null });
    current.scores = { harassment: 0.9 };
    expect(stored.text_at).toBe(new Date(NOW).toISOString());
    expect(await textHash({ surface: 'video_comment', subjectId: 'c-2' }, TEXT)).not.toBe(await textHash({ surface: 'video_comment', subjectId: 'c-1' }, TEXT));
    answer(db, signalId!, 'disagree');
    await eraseUserModerationData(db, 'u-1', 'deleted-user');
    expect(row(db, signalId!)).toMatchObject({ text_hash: null, checked_text: null, found_json: null, author_id: 'deleted-user' });
    expect((await scan()).decision).toBe('would_flag');
  });
});
