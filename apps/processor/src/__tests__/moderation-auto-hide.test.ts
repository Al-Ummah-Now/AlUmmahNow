/**
 * Enforced AI hide (spec M2): spam and charity scams from low-trust authors are hidden reversibly, the way a
 * reviewer's Hide is; restore undoes it; everything else goes to a person. Real D1 schemas (node:sqlite),
 * mocked Workers AI, an in-memory R2 bucket with etags.
 */
import { join } from 'path';
import { createLogger } from '@al-ummah/logger';
import { applyModerationHold, DEFAULT_MODERATION_POLICIES, type ModerationScanPayload } from '@al-ummah/shared-types';
import { handleModerationScan } from '../moderation/consumer';
import { decide } from '../moderation/decide';
import { applyAutoHide, autoHideMessage, isAutoHidePayload } from '../moderation/auto-hide';
import { isLowTrust, LOW_TRUST_ACCOUNT_AGE_MS, readAuthorFacts } from '../moderation/trust';
import { MessageProcessor } from '../messageProcessor';
import { createSqliteD1, REPORTS_MIGRATIONS_DIR } from './sqlite-d1';
import { MessageType, type AlUmmahMessage, type QueueEnvironment } from '../types';
import { firstAnswer, isSecondLook, secondAnswer } from './text-check-answers';

const SEARCH_MIGRATIONS_DIR = join(__dirname, '..', '..', '..', 'api-videos', 'migrations', 'search');
const logger = createLogger('processor-test', { logLevel: 'error' });
const NOW = Date.parse('2026-12-15T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const GEMMA = '@cf/google/gemma-4-26b-a4b-it';

/** The first look gives these scores, and the second one agrees. */
function mockAi(ext: Record<string, number>) {
  return {
    run: jest.fn(async (model: string, input?: unknown) =>
      model === GEMMA ? { response: isSecondLook(input) ? secondAnswer(input) : firstAnswer(ext), usage: { prompt_tokens: 500, completion_tokens: 30 } } : { response: { safe: true, categories: [] }, usage: { prompt_tokens: 400, completion_tokens: 2 } }
    ),
  };
}

/** In-memory R2 bucket with etags and conditional puts (null when the etag moved on). */
function memoryBucket(initial: Record<string, unknown> = {}) {
  const store = new Map<string, { body: string; etag: string }>();
  let n = 0;
  for (const [k, v] of Object.entries(initial)) store.set(k, { body: JSON.stringify(v), etag: `e${n++}` });
  return {
    store,
    read: (key: string) => JSON.parse(store.get(key)!.body),
    get: jest.fn(async (key: string) => {
      const o = store.get(key);
      return o ? { etag: o.etag, text: async () => o.body } : null;
    }),
    put: jest.fn(async (key: string, body: string, options?: { onlyIf?: { etagMatches?: string } }) => {
      const current = store.get(key);
      if (options?.onlyIf?.etagMatches && current?.etag !== options.onlyIf.etagMatches) return null;
      store.set(key, { body, etag: `e${n++}` });
      return {};
    }),
  };
}

const enforce = (over: Record<string, Partial<typeof DEFAULT_MODERATION_POLICIES.spam>>) =>
  Object.fromEntries(Object.entries(over).map(([k, v]) => [k, { mode: 'enforce', ...v }]));

function setup(opts: { ext: Record<string, number>; policies?: Record<string, unknown> }) {
  const db = createSqliteD1(REPORTS_MIGRATIONS_DIR);
  const search = createSqliteD1(SEARCH_MIGRATIONS_DIR);
  const set = (key: string, value: unknown) => db.raw.prepare('INSERT INTO moderation_config (key, value, updated_at) VALUES (?, ?, ?)').run(key, JSON.stringify(value), 'now');
  set('enabled', true);
  set('extensions_enabled', true);
  if (opts.policies) set('policies', opts.policies);
  const videos = memoryBucket({ 'v-1': { id: 'v-1', channelId: 'ch-1', comments: [{ id: 'c-1', text: 'buy now' }, { id: 'c-0', text: 'hi', replies: [{ id: 'c-2', text: 'scam' }] }] } });
  const queue = { send: jest.fn<Promise<void>, [AlUmmahMessage]>(async () => undefined) };
  const env = { REPORTS_DB: db, SEARCH_DB: search, AI: mockAi(opts.ext), AI_MODERATION_ENABLED: 'true', videos, MESSAGE_QUEUE: queue };
  search.raw.prepare("INSERT INTO content_ownership (kind, id, owner_id, channel_id) VALUES ('video', 'v-1', 'owner', 'ch-1')").run();
  return { db, search, videos, queue, env };
}

const payload = (extra: Partial<ModerationScanPayload> = {}): ModerationScanPayload => ({
  surface: 'video_comment',
  subjectId: 'c-1',
  parentId: 'v-1',
  authorId: 'u-1',
  event: 'create',
  text: 'buy followers now www.boost-subs.example',
  timestamp: new Date(NOW).toISOString(),
  ...extra,
});

/** An established author: an old profile and an earlier published comment. */
function establish(search: ReturnType<typeof createSqliteD1>, userId = 'u-1') {
  search.raw.prepare("INSERT INTO content_ownership (kind, id, created_at) VALUES ('profile', ?, ?)").run(userId, NOW - 90 * DAY);
  search.raw
    .prepare("INSERT INTO channel_comments (comment_id, channel_id, target_kind, target_id, author_user_id, status, created_at, updated_at) VALUES ('old', 'ch-9', 'video', 'v-9', ?, 'published', 'x', 'x')")
    .run(userId);
}

const signalRow = (db: ReturnType<typeof createSqliteD1>) => db.raw.prepare('SELECT * FROM moderation_signals').get() as Record<string, unknown>;
const aiActions = (db: ReturnType<typeof createSqliteD1>) => db.raw.prepare("SELECT * FROM moderation_actions WHERE actor_type = 'ai'").all();

describe('decide: automatic hide', () => {
  const policies = { ...DEFAULT_MODERATION_POLICIES, spam: { ...DEFAULT_MODERATION_POLICIES.spam, mode: 'enforce' as const }, charity_scam: { ...DEFAULT_MODERATION_POLICIES.charity_scam, mode: 'enforce' as const } };

  it('enforce: hides spam above the threshold where hide is available', () => {
    expect(decide({ spam: 0.95 }, policies, { lowTrust: false, autoHideAvailable: true })).toMatchObject({ decision: 'hide', topCategory: 'spam', topScore: 0.95 });
    expect(decide({ spam: 0.85 }, policies, { lowTrust: false, autoHideAvailable: true }).decision).toBe('none');
  });

  it('shadow: records would_hide and takes no action', () => {
    expect(decide({ spam: 0.95 }, DEFAULT_MODERATION_POLICIES, { lowTrust: false, autoHideAvailable: true }).decision).toBe('would_hide');
  });

  it('lowTrust gate: a charity scam hides only for a low-trust author', () => {
    expect(decide({ charity_scam: 0.95 }, policies, { lowTrust: true, autoHideAvailable: true }).decision).toBe('hide');
    const r = decide({ charity_scam: 0.95 }, policies, { lowTrust: false, autoHideAvailable: true });
    expect(r).toMatchObject({ decision: 'flag', note: 'charity_scam hides only for low-trust authors' });
  });

  it('a surface that cannot be hidden goes to a person', () => {
    expect(decide({ spam: 0.95 }, policies, { lowTrust: true, autoHideAvailable: false })).toMatchObject({ decision: 'flag', note: expect.stringMatching(/human review/) });
  });
});

describe('isLowTrust', () => {
  const old = NOW - 30 * DAY;
  it('new account or no prior approved content is low trust', () => {
    expect(isLowTrust({ accountCreatedAt: NOW - DAY, hasPriorApprovedContent: true, channelMember: false }, NOW)).toBe(true);
    expect(isLowTrust({ accountCreatedAt: old, hasPriorApprovedContent: false, channelMember: false }, NOW)).toBe(true);
    expect(isLowTrust({ accountCreatedAt: null, hasPriorApprovedContent: true, channelMember: false }, NOW)).toBe(true);
  });
  it('an established account with approved content is not', () => {
    expect(isLowTrust({ accountCreatedAt: old, hasPriorApprovedContent: true, channelMember: false }, NOW)).toBe(false);
    expect(isLowTrust({ accountCreatedAt: NOW - LOW_TRUST_ACCOUNT_AGE_MS, hasPriorApprovedContent: true, channelMember: false }, NOW)).toBe(false);
  });
  it('a member of the channel is never low trust', () => {
    expect(isLowTrust({ accountCreatedAt: NOW, hasPriorApprovedContent: false, channelMember: true }, NOW)).toBe(false);
  });
});

describe('readAuthorFacts', () => {
  it('reads profile age, prior approved content and membership of the video’s channel', async () => {
    const { search, env } = setup({ ext: {} });
    expect(await readAuthorFacts(env, payload())).toEqual({ accountCreatedAt: null, hasPriorApprovedContent: false, channelMember: false });
    establish(search);
    // The comment being scanned itself does not count as prior content
    search.raw.prepare("INSERT INTO channel_comments (comment_id, channel_id, target_kind, target_id, author_user_id, status, created_at, updated_at) VALUES ('c-1', 'ch-1', 'video', 'v-1', 'u-2', 'published', 'x', 'x')").run();
    search.raw.prepare("INSERT INTO channel_access (channel_id, user_id, role) VALUES ('ch-1', 'u-1', 'moderator')").run();
    expect(await readAuthorFacts(env, payload())).toEqual({ accountCreatedAt: NOW - 90 * DAY, hasPriorApprovedContent: true, channelMember: true });
    // u-2 only has the scanned comment; held or removed content is not approved content
    search.raw.prepare("INSERT INTO channel_comments (comment_id, channel_id, target_kind, target_id, author_user_id, status, created_at, updated_at) VALUES ('h', 'ch-1', 'video', 'v-1', 'u-2', 'held', 'x', 'x')").run();
    expect((await readAuthorFacts(env, payload({ authorId: 'u-2' })))?.hasPriorApprovedContent).toBe(false);
  });

  it('a live chat message counts the stream’s channel and earlier chat messages', async () => {
    const { search, env } = setup({ ext: {} });
    search.raw.prepare("INSERT INTO live_chat_messages (id, stream_id, user_id, author_name, text, status, created_at, updated_at) VALUES ('m-0', 's-1', 'u-1', 'U', 't', 'published', 1, 1)").run();
    search.raw.prepare("INSERT INTO channel_access (channel_id, user_id, role) VALUES ('ch-live', 'u-1', 'owner')").run();
    expect(await readAuthorFacts(env, payload({ surface: 'live_chat', subjectId: 'm-1', parentId: 's-1', channelId: 'ch-live' }))).toMatchObject({ hasPriorApprovedContent: true, channelMember: true });
  });
});

describe('handleModerationScan: automatic hide', () => {
  it('enforce: records the AI hide with its category and score, and queues the hide', async () => {
    const { db, queue, env } = setup({ ext: { spam: 0.97 }, policies: enforce({ spam: {} }) });
    const out = await handleModerationScan(payload(), env, logger, { lastAttempt: true, now: NOW });
    expect(out.decision).toBe('hide');
    const s = signalRow(db);
    expect(s).toMatchObject({ decision: 'hide', review_status: 'pending', top_category: 'spam', top_score: 0.97 });
    expect(aiActions(db)).toEqual([expect.objectContaining({ action: 'hide', category: 'spam', score: 0.97, signal_id: s.id })]);
    expect(queue.send).toHaveBeenCalledTimes(1);
    const message = queue.send.mock.calls[0]![0];
    expect(message).toMatchObject({ type: MessageType.ModerationAutoHide, payload: { signalId: s.id, surface: 'video_comment', subjectId: 'c-1', parentId: 'v-1' } });
  });

  it('shadow: would_hide is recorded, nothing is hidden or queued', async () => {
    const { db, queue, videos, env } = setup({ ext: { spam: 0.97 } });
    expect((await handleModerationScan(payload(), env, logger, { lastAttempt: true, now: NOW })).decision).toBe('would_hide');
    expect(aiActions(db)[0]).toMatchObject({ action: 'would_hide', category: 'spam' });
    expect(queue.send).not.toHaveBeenCalled();
    expect(videos.put).not.toHaveBeenCalled();
  });

  it('charity scam: hidden for a new author, flagged for an established one', async () => {
    const policies = enforce({ charity_scam: {} });
    const fresh = setup({ ext: { charity_scam: 0.95 }, policies });
    expect((await handleModerationScan(payload(), fresh.env, logger, { lastAttempt: true, now: NOW })).decision).toBe('hide');

    const known = setup({ ext: { charity_scam: 0.95 }, policies });
    establish(known.search);
    expect((await handleModerationScan(payload(), known.env, logger, { lastAttempt: true, now: NOW })).decision).toBe('flag');
    expect(known.queue.send).not.toHaveBeenCalled();
  });

  it('charity scam: an unreadable trust index is treated as not low trust (a person decides)', async () => {
    const { env } = setup({ ext: { charity_scam: 0.95 }, policies: enforce({ charity_scam: {} }) });
    const broken = { ...env, SEARCH_DB: { prepare: () => { throw new Error('D1 down'); } } };
    expect((await handleModerationScan(payload(), broken, logger, { lastAttempt: true, now: NOW })).decision).toBe('flag');
  });

  it('a post comment is never hidden automatically: flagged for a person', async () => {
    const { queue, env } = setup({ ext: { spam: 0.97 }, policies: enforce({ spam: {} }) });
    expect((await handleModerationScan(payload({ surface: 'post_comment', parentId: 'p-1' }), env, logger, { lastAttempt: true, now: NOW })).decision).toBe('flag');
    expect(queue.send).not.toHaveBeenCalled();
  });

  it('never hides another category, whatever the config says', async () => {
    const { env } = setup({ ext: { harassment: 0.99 }, policies: enforce({ harassment: { action: 'hide' } }) });
    expect((await handleModerationScan(payload(), env, logger, { lastAttempt: true, now: NOW })).decision).toBe('flag');
  });

  it('without a queue binding the hide is applied inline', async () => {
    const { videos, env } = setup({ ext: { spam: 0.97 }, policies: enforce({ spam: {} }) });
    await handleModerationScan(payload(), { ...env, MESSAGE_QUEUE: undefined }, logger, { lastAttempt: true, now: NOW });
    expect(videos.read('v-1').comments[0]).toMatchObject({ id: 'c-1', status: 'held', heldBy: 'moderation' });
  });
});

describe('applyAutoHide and restore', () => {
  async function scanned() {
    const ctx = setup({ ext: { spam: 0.97 }, policies: enforce({ spam: {} }) });
    await handleModerationScan(payload(), ctx.env, logger, { lastAttempt: true, now: NOW });
    const message = ctx.queue.send.mock.calls[0]![0];
    if (!isAutoHidePayload(message.payload)) throw new Error('bad payload');
    return { ...ctx, hide: message.payload, message };
  }

  it('holds the comment the way a reviewer’s Hide does, and restore undoes it', async () => {
    const { env, videos, hide } = await scanned();
    expect(await applyAutoHide(env, hide, logger)).toBe('hidden');
    const comments = videos.read('v-1').comments;
    expect(comments[0]).toMatchObject({ status: 'held', heldBy: 'moderation', text: 'buy now' });
    // Idempotent: a retry changes nothing
    expect(await applyAutoHide(env, hide, logger)).toBe('already_hidden');
    // Restore (admin-api setCommentHidden uses the same hold)
    expect(applyModerationHold(comments, 'c-1', false)).toBe(true);
    expect(comments[0]).toEqual({ id: 'c-1', text: 'buy now' });
  });

  it('a creator’s own hold is never released by restore', () => {
    const comments = [{ id: 'c', status: 'held' }];
    expect(applyModerationHold(comments, 'c', false)).toBe(false);
    expect(comments[0]).toEqual({ id: 'c', status: 'held' });
    expect(applyModerationHold(comments, 'nope', true)).toBe('missing');
  });

  it('a comment that waited for its channel waits again after hide and restore', () => {
    const comments: Array<{ id: string; status?: string; heldBy?: string; heldFrom?: string }> = [{ id: 'c', status: 'held' }];
    expect(applyModerationHold(comments, 'c', true)).toBe(true);
    expect(comments[0]).toMatchObject({ status: 'held', heldBy: 'moderation' });
    expect(applyModerationHold(comments, 'c', true)).toBe(false);
    expect(applyModerationHold(comments, 'c', false)).toBe(true);
    expect(comments[0]).toEqual({ id: 'c', status: 'held' });
  });

  it('hides a reply too', async () => {
    const { env, videos, hide } = await scanned();
    expect(await applyAutoHide(env, { ...hide, subjectId: 'c-2' }, logger)).toBe('hidden');
    expect(videos.read('v-1').comments[1].replies[0]).toMatchObject({ id: 'c-2', status: 'held', heldBy: 'moderation' });
  });

  it('a late retry or DLQ replay never undoes a person’s restore', async () => {
    const { env, db, videos, hide } = await scanned();
    db.raw.prepare("UPDATE moderation_signals SET handled_action = 'restore' WHERE id = ?").run(hide.signalId);
    expect(await applyAutoHide(env, hide, logger)).toBe('overruled');
    expect(videos.put).not.toHaveBeenCalled();
  });

  it('retries the conditional write when the video changed meanwhile', async () => {
    const { env, videos, hide } = await scanned();
    // A concurrent writer moves the etag once
    videos.put.mockImplementationOnce(async () => null);
    expect(await applyAutoHide(env, hide, logger)).toBe('hidden');
    expect(videos.put).toHaveBeenCalledTimes(2);
  });

  it('hides a live chat message through api-videos as the AI actor', async () => {
    const { env, hide } = await scanned();
    const fetch = jest.fn(async () => new Response(JSON.stringify({ success: true, result: { found: true, changed: true } }), { status: 200 }));
    const out = await applyAutoHide({ ...env, VIDEOS: { fetch }, INTERNAL_API_KEY: 'k' }, { ...hide, surface: 'live_chat', subjectId: 'm-1', parentId: 's-1' }, logger);
    expect(out).toBe('hidden');
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://videos.internal/internal/admin/live-moderation');
    expect((init.headers as Record<string, string>)['X-Admin-Actor']).toBe('ai-moderation');
    expect(JSON.parse(String(init.body))).toEqual({ entityType: 'live_chat', entityId: 'm-1', action: 'removed' });
  });

  it('a failure throws so the videos queue retries it, then the DLQ', async () => {
    const { env, hide, message } = await scanned();
    const fetch = jest.fn(async () => new Response('down', { status: 503 }));
    await expect(applyAutoHide({ ...env, VIDEOS: { fetch }, INTERNAL_API_KEY: 'k' }, { ...hide, surface: 'live_chat' }, logger)).rejects.toThrow('503');
    // The message processor reports it as a retryable failure
    const processor = new MessageProcessor(logger);
    const result = await processor.processMessage({ ...message, payload: { ...message.payload, surface: 'live_chat' } }, { ...env, VIDEOS: { fetch }, INTERNAL_API_KEY: 'k', MESSAGE_ARCHIVE: 'off' } as unknown as QueueEnvironment);
    expect(result.success).toBe(false);
  });

  it('the message processor applies a queued hide', async () => {
    const { env, videos, message } = await scanned();
    const result = await new MessageProcessor(logger).processMessage(message, { ...env, MESSAGE_ARCHIVE: 'off' } as unknown as QueueEnvironment);
    expect(result.success).toBe(true);
    expect(videos.read('v-1').comments[0]).toMatchObject({ status: 'held', heldBy: 'moderation' });
    expect(autoHideMessage(isAutoHidePayload(message.payload) ? message.payload : (null as never), NOW).id).toBe(message.id);
  });
});
