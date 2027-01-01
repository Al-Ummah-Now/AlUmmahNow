import { join } from 'path';
import { createLogger } from '@al-ummah/logger';
import worker, { handleDeadLetterRequest, jobSourcesOf, runScheduled } from '../index';
import { isDeadLetterQueue, processDeadLetterBatch } from '../dlq/consumer';
import { DEAD_LETTER_MAX_BODY, DEAD_LETTER_RETENTION_MS, listDeadLetters, replayDeadLetter, storeDeadLetter, toDeadLetterRecord } from '../dlq/store';
import { MessageType, type AlUmmahMessage, type QueueEnvironment } from '../types';
import type { JobsQueueMessage } from '@al-ummah/shared-types';
import { createSqliteD1 } from './sqlite-d1';

const logger = createLogger('dlq-test', { logLevel: 'error' });

function queueMessage(id: string, body: unknown, attempts = 1) {
  return { id, body, attempts, ack: jest.fn(), retry: jest.fn() };
}

function videoMessage(overrides: Partial<AlUmmahMessage> = {}): AlUmmahMessage {
  return { id: 'm-1', type: MessageType.ChannelTabUpdate, timestamp: 1_700_000_000_000, payload: { channelId: 'c1' }, ...overrides };
}

it.each(['processing-check', 'yt-list', 'account-event', 'status-confirm'])('identifies %s on the shared DLQ', (kind) => {
  const record = toDeadLetterRecord({ queueMessageId: 'delivery', dlq: 'shared-dlq', attempts: 1, body: { kind } }, 1);
  expect(record.type_name).toBe(kind);
});

it.each([[{ type: '', kind: 'processing-check' }, 'processing-check'], [{ type: '' }, 'unknown']] as const)(
  'falls back when the message type is empty', (body, expected) => {
    expect(toDeadLetterRecord({ queueMessageId: 'delivery', dlq: 'shared-dlq', attempts: 1, body }, 1).type_name).toBe(expected);
  },
);

describe('isDeadLetterQueue', () => {
  it.each([
    ['al-ummah-now-dlq', true],
    ['al-ummah-now-dlq-qa', true],
    ['al-ummah-now-dlq-stage', true],
    ['al-ummah-now-videos-qa', false],
    ['al-ummah-now-moderation', false],
    ['al-ummah-now-transcode-dlq-stage', true],
    [undefined, false],
  ])('%s -> %s', (queue, expected) => {
    expect(isDeadLetterQueue(queue)).toBe(expected);
  });
});

describe('processDeadLetterBatch', () => {
  it('stores each dead letter, logs an alert and acks', async () => {
    const db = createSqliteD1();
    const errorSpy = jest.spyOn(logger, 'error');
    const msg = queueMessage('q-1', videoMessage({ failureReason: 'boom' }), 1);
    await processDeadLetterBatch({ queue: 'al-ummah-now-dlq-qa', messages: [msg] }, { NOTIFICATIONS_DB: db, ENVIRONMENT: 'qa' }, logger, 1000);

    expect(msg.ack).toHaveBeenCalled();
    expect(msg.retry).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith('[DLQ] Message dead-lettered', expect.objectContaining({ alert: 'queue_dead_letter', type: 'ChannelTabUpdate', dlq: 'al-ummah-now-dlq-qa' }));
    const [row] = await listDeadLetters(db);
    expect(row).toEqual(
      expect.objectContaining({ id: 'q-1', message_id: 'm-1', message_type: MessageType.ChannelTabUpdate, type_name: 'ChannelTabUpdate', source: 'videos', failure_reason: 'boom', received_at: 1000, replayed_at: null })
    );
    errorSpy.mockRestore();
  });

  it('classifies moderation scans and odd bodies', async () => {
    const db = createSqliteD1();
    const scan = queueMessage('q-2', { id: 's-1', type: MessageType.ModerationScan, timestamp: 1, payload: {} });
    const legacy = queueMessage('q-3', { type: 'SCHEDULER_METRICS', processed: 1 });
    const junk = queueMessage('q-4', 'not an object');
    const job = queueMessage('q-5', { id: 'j-1', type: MessageType.AdminJob, timestamp: 1, payload: { jobId: 'job_1' } });
    await processDeadLetterBatch({ queue: 'al-ummah-now-dlq', messages: [scan, legacy, junk, job] }, { NOTIFICATIONS_DB: db, ENVIRONMENT: 'production' }, logger, 5);
    const rows = await listDeadLetters(db);
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(byId['q-2']).toEqual(expect.objectContaining({ source: 'moderation', type_name: 'ModerationScan' }));
    expect(byId['q-5']).toEqual(expect.objectContaining({ source: 'admin-jobs', type_name: 'AdminJob' }));
    expect(byId['q-3']).toEqual(expect.objectContaining({ source: 'videos', type_name: 'SCHEDULER_METRICS', message_type: null }));
    expect(byId['q-4']).toEqual(expect.objectContaining({ type_name: 'unknown', body_json: '"not an object"' }));
  });

  it('is idempotent on redelivery', async () => {
    const db = createSqliteD1();
    const env = { NOTIFICATIONS_DB: db, ENVIRONMENT: 'qa' };
    await processDeadLetterBatch({ queue: 'al-ummah-now-dlq-qa', messages: [queueMessage('q-1', videoMessage())] }, env, logger, 1);
    await processDeadLetterBatch({ queue: 'al-ummah-now-dlq-qa', messages: [queueMessage('q-1', videoMessage(), 2)] }, env, logger, 2);
    expect(await listDeadLetters(db)).toHaveLength(1);
  });

  it('keeps the message in the DLQ when it cannot be stored', async () => {
    const unbound = queueMessage('q-1', videoMessage());
    await processDeadLetterBatch({ queue: 'al-ummah-now-dlq-qa', messages: [unbound] }, { ENVIRONMENT: 'qa' }, logger);
    expect(unbound.retry).toHaveBeenCalled();
    expect(unbound.ack).not.toHaveBeenCalled();

    const failing = queueMessage('q-2', videoMessage());
    const brokenDb = { prepare: () => ({ bind: () => ({ run: async () => { throw new Error('D1 down'); } }) }) } as unknown as QueueEnvironment['NOTIFICATIONS_DB'];
    await processDeadLetterBatch({ queue: 'al-ummah-now-dlq-qa', messages: [failing] }, { NOTIFICATIONS_DB: brokenDb, ENVIRONMENT: 'qa' }, logger);
    expect(failing.retry).toHaveBeenCalled();
  });

  it('truncates very large bodies and refuses to replay them', async () => {
    const db = createSqliteD1();
    const big = videoMessage({ payload: { blob: 'x'.repeat(DEAD_LETTER_MAX_BODY + 10) } });
    await processDeadLetterBatch({ queue: 'al-ummah-now-dlq-qa', messages: [queueMessage('q-big', big)] }, { NOTIFICATIONS_DB: db, ENVIRONMENT: 'qa' }, logger);
    const [row] = await listDeadLetters(db);
    expect(row?.body_truncated).toBe(1);
    expect(row?.body_json.length).toBe(DEAD_LETTER_MAX_BODY);
    const queue = { send: jest.fn() };
    expect(await replayDeadLetter(db, queue, 'q-big')).toEqual(expect.objectContaining({ status: 'not_replayable' }));
    expect(queue.send).not.toHaveBeenCalled();
  });
});

describe('replayDeadLetter', () => {
  async function seeded(body: unknown = videoMessage({ failureReason: 'x', retryCount: 3, failedAt: 'then' }), id = 'q-1') {
    const db = createSqliteD1();
    await processDeadLetterBatch({ queue: 'al-ummah-now-dlq-qa', messages: [queueMessage(id, body)] }, { NOTIFICATIONS_DB: db, ENVIRONMENT: 'qa' }, logger, 1);
    return db;
  }

  it('re-sends the original message once, without failure bookkeeping', async () => {
    const db = await seeded();
    const queue = { send: jest.fn().mockResolvedValue(undefined) };
    expect(await replayDeadLetter(db, queue, 'q-1', 50)).toEqual({ status: 'replayed', messageId: 'm-1' });
    expect(queue.send).toHaveBeenCalledWith({ id: 'm-1', type: MessageType.ChannelTabUpdate, timestamp: 1_700_000_000_000, payload: { channelId: 'c1' } });
    expect(await replayDeadLetter(db, queue, 'q-1', 60)).toEqual({ status: 'already_replayed' });
    expect(queue.send).toHaveBeenCalledTimes(1);
    expect(await listDeadLetters(db)).toHaveLength(0);
    expect((await listDeadLetters(db, { includeReplayed: true }))[0]?.replayed_at).toBe(50);
  });

  it('releases the claim when the send fails', async () => {
    const db = await seeded();
    const failing = { send: jest.fn().mockRejectedValue(new Error('queue down')) };
    await expect(replayDeadLetter(db, failing, 'q-1')).rejects.toThrow('queue down');
    const ok = { send: jest.fn().mockResolvedValue(undefined) };
    expect((await replayDeadLetter(db, ok, 'q-1')).status).toBe('replayed');
  });

  it('refuses moderation scans, unknown ids and non-messages', async () => {
    const queue = { send: jest.fn() };
    const scanDb = await seeded({ id: 's', type: MessageType.ModerationScan, timestamp: 1, payload: {} });
    expect((await replayDeadLetter(scanDb, queue, 'q-1')).status).toBe('not_replayable');
    expect((await replayDeadLetter(scanDb, queue, 'nope')).status).toBe('not_found');
    // Admin jobs are retried from admin (the job's Retry), which resets the job row too
    const jobDb = await seeded({ id: 'j', type: MessageType.AdminJob, timestamp: 1, payload: { jobId: 'job_1' } });
    expect((await replayDeadLetter(jobDb, queue, 'q-1')).status).toBe('not_replayable');
    const legacyDb = await seeded({ type: 'SCHEDULER_METRICS' });
    expect((await replayDeadLetter(legacyDb, queue, 'q-1')).status).toBe('not_replayable');
    expect(queue.send).not.toHaveBeenCalled();
  });
});

describe('the notice of a new video', () => {
  const realFetch = global.fetch;
  afterEach(() => void (global.fetch = realFetch));
  const OWNER = `usr_${'a'.repeat(32)}`;
  const notice = (extra: object = {}) => ({
    id: 'n-1', type: MessageType.NotificationFanout, timestamp: 5, failureReason: 'D1 error', retryCount: 3,
    payload: { kind: 'new_video', channelId: 'c1', entityId: 'v1', isHighlight: true, params: { videoTitle: 'Patience' }, actorUserId: OWNER, ...extra },
  });
  async function deadLettered(body: unknown, owner: string | null = OWNER) {
    const actions: Array<Record<string, unknown>> = [];
    global.fetch = jest.fn(async (_url: unknown, init?: RequestInit) => {
      actions.push(...(JSON.parse(String(init?.body)).events ?? []).map((e: { message?: string; action: Record<string, unknown> }) => ({ ...e.action, message: e.message })));
      return new Response(null, { status: 202 });
    }) as typeof fetch;
    const pending: Promise<unknown>[] = [];
    const db = createSqliteD1();
    const search = createSqliteD1(join(__dirname, '../../../api-videos/migrations/search'));
    if (owner) search.raw.prepare("INSERT INTO content_ownership (kind, id, owner_id) VALUES ('video', 'v1', ?)").run(owner);
    await processDeadLetterBatch({ queue: 'al-ummah-now-dlq-qa', messages: [queueMessage('q-1', body)] }, { NOTIFICATIONS_DB: db, ENVIRONMENT: 'qa', INTERNAL_API_KEY: 'k', ERRORS_INGEST_URL: 'https://admin.test/internal/errors' } as never, logger, 1, { waitUntil: (p: Promise<unknown>) => void pending.push(p) });
    await Promise.all(pending);
    return { db, search, action: actions[0] };
  }

  it('says on the Errors page that its subscribers were not told, with the video and a Retry', async () => {
    const { action } = await deadLettered(notice());
    expect(action).toEqual(expect.objectContaining({ title: 'New-video notices not sent', itemType: 'video', itemId: 'v1', itemUrl: '/videos/v1', retry: { kind: 'service', service: 'processor', path: '/dlq/replay', body: { id: 'q-1' } } }));
    expect(action.message).toBe('The subscribers got no notice of this new video. Sending again reaches only those who have not had it. Cause: D1 error');
    for (const later of [{ afterUserId: 'u5' }, { credited: { channels: ['b'], turn: 1 } }]) expect((await deadLettered(notice(later))).action.message).toMatch(/^Some subscribers got no notice/);
    // A post's is an ordinary dead letter
    expect((await deadLettered(notice({ kind: 'new_post' }))).action.title).toBe('Queue message dead-lettered (NotificationFanout)');
  });

  it('is sent again as it was, though its uploader is stored hashed', async () => {
    const { db, search } = await deadLettered(notice());
    expect(JSON.stringify(await listDeadLetters(db))).not.toContain(OWNER);
    const queue = { send: jest.fn().mockResolvedValue(undefined) };
    expect((await replayDeadLetter(db, queue, 'q-1', 9, search)).status).toBe('replayed');
    const sent: Record<string, unknown> = { ...notice() };
    delete sent.failureReason;
    delete sent.retryCount;
    expect(queue.send).toHaveBeenCalledWith(sent);
  });

  it('is not sent for a deleted video, one that changed hands, or without the index', async () => {
    const queue = { send: jest.fn() };
    const other = await deadLettered(notice(), `usr_${'b'.repeat(32)}`);
    expect((await replayDeadLetter(other.db, queue, 'q-1', 9, other.search)).status).toBe('not_replayable');
    const gone = await deadLettered(notice());
    gone.search.raw.prepare('UPDATE content_ownership SET is_deleted = 1').run();
    expect((await replayDeadLetter(gone.db, queue, 'q-1', 9, gone.search)).status).toBe('not_replayable');
    expect((await replayDeadLetter(gone.db, queue, 'q-1', 9)).status).toBe('not_replayable');
    expect(queue.send).not.toHaveBeenCalled();
  });
});

describe('processor worker DLQ wiring', () => {
  function env(db: ReturnType<typeof createSqliteD1>, overrides: Partial<QueueEnvironment> = {}): QueueEnvironment {
    return {
      MESSAGE_QUEUE: { send: jest.fn().mockResolvedValue(undefined) },
      MESSAGES_BUCKET: { put: jest.fn(), get: jest.fn().mockResolvedValue(null), list: jest.fn() },
      community_posts: { put: jest.fn(), get: jest.fn(), list: jest.fn() },
      REPORTS_DB: { prepare: () => ({ bind: () => ({ run: async () => ({ success: true }), first: async () => null, all: async () => ({ results: [] }) }) }) } as unknown as QueueEnvironment['REPORTS_DB'],
      NOTIFICATIONS_DB: db,
      ENVIRONMENT: 'qa',
      LOG_LEVEL: 'error',
      INTERNAL_API_KEY: 'secret',
      ...overrides,
    };
  }

  it('routes DLQ batches to the dead-letter store instead of processing them', async () => {
    const db = createSqliteD1();
    const e = env(db);
    const msg = queueMessage('q-1', videoMessage());
    await worker.queue({ queue: 'al-ummah-now-dlq-qa', messages: [msg] } as never, e);
    expect(msg.ack).toHaveBeenCalled();
    expect(e.MESSAGES_BUCKET.put).not.toHaveBeenCalled();
    expect(await listDeadLetters(db)).toHaveLength(1);
  });

  it('protects the dead-letter API with INTERNAL_API_KEY and replays through it', async () => {
    const db = createSqliteD1();
    const e = env(db);
    await worker.queue({ queue: 'al-ummah-now-dlq-qa', messages: [queueMessage('q-1', videoMessage())] } as never, e);
    const call = (path: string, init: RequestInit = {}) => handleDeadLetterRequest(new Request(`https://p${path}`, init), new URL(`https://p${path}`), e, logger);

    expect((await call('/dlq')).status).toBe(401);
    expect((await call('/dlq', { headers: { 'X-API-Key': 'wrong!' } })).status).toBe(401);

    const list = await call('/dlq', { headers: { 'X-API-Key': 'secret' } });
    expect(list.status).toBe(200);
    expect(((await list.json()) as { deadLetters: unknown[] }).deadLetters).toHaveLength(1);

    const replay = await call('/dlq/replay', { method: 'POST', headers: { 'X-API-Key': 'secret' }, body: JSON.stringify({ id: 'q-1' }) });
    expect(replay.status).toBe(200);
    expect(e.MESSAGE_QUEUE?.send).toHaveBeenCalledTimes(1);
    const again = await call('/dlq/replay', { method: 'POST', headers: { 'X-API-Key': 'secret' }, body: JSON.stringify({ id: 'q-1' }) });
    expect(again.status).toBe(409);
    expect((await call('/dlq/replay', { method: 'POST', headers: { 'X-API-Key': 'secret' }, body: '{}' })).status).toBe(400);
  });

  it('describes dead letters for the admin-api sweep: the admin job and whether it was replayed (#2198)', async () => {
    const db = createSqliteD1();
    const e = env(db);
    const job = queueMessage('q-j', { id: 'd-1', type: MessageType.AdminJob, timestamp: 1, payload: { jobId: 'job_abc' } });
    const scan = toDeadLetterRecord({ queueMessageId: 'q-r', dlq: 'al-ummah-now-dlq-qa', attempts: 1, body: { id: 'd-2', type: MessageType.VideoReviewScan, payload: { videoId: 'v1', reviewId: 'rev_1' } } }, 1);
    await storeDeadLetter(db, scan);
    await storeDeadLetter(db, { ...scan, id: 'q-cut', body_json: scan.body_json.slice(0, -2), body_truncated: 1 });
    await storeDeadLetter(db, toDeadLetterRecord({ queueMessageId: 'q-c', dlq: 'al-ummah-now-dlq-qa', attempts: 1, body: { id: 'd-3', type: MessageType.CategorySuggest, payload: { subjectId: 'v1', subjectType: 'video', reason: 'upload' } } }, 1));
    await worker.queue({ queue: 'al-ummah-now-dlq-qa', messages: [queueMessage('q-1', videoMessage()), job] } as never, e);
    const call = (body: unknown, key = 'secret') =>
      handleDeadLetterRequest(new Request('https://p/dlq/describe', { method: 'POST', headers: { 'X-API-Key': key }, body: JSON.stringify(body) }), new URL('https://p/dlq/describe'), e, logger);
    expect((await call({ ids: ['q-1'] }, 'wrong!')).status).toBe(401);
    expect((await call({})).status).toBe(400);
    expect((await call({ ids: Array.from({ length: 101 }, (_, i) => `q-${i}`) })).status).toBe(400);
    await replayDeadLetter(db, e.MESSAGE_QUEUE, 'q-1');
    const res = await call({ ids: ['q-1', 'q-j', 'q-r', 'q-cut', 'q-c', 'q-gone'] });
    expect(res.status).toBe(200);
    const { deadLetters } = (await res.json()) as { deadLetters: unknown[] };
    expect(deadLetters).toEqual(
      expect.arrayContaining([
        { id: 'q-1', source: 'videos', jobId: null, replayed: true },
        { id: 'q-j', source: 'admin-jobs', jobId: 'job_abc', replayed: false },
        { id: 'q-r', source: 'videos', jobId: null, reviewId: 'rev_1', replayed: false },
        { id: 'q-cut', source: 'videos', jobId: null, reviewId: 'rev_1', replayed: false },
        { id: 'q-c', source: 'videos', jobId: null, categorySubject: 'v1', replayed: false },
      ])
    );
    expect(deadLetters).toHaveLength(5);
  });

  it('purges dead letters past retention on the daily cron', async () => {
    const db = createSqliteD1();
    const now = 100 * DEAD_LETTER_RETENTION_MS;
    await processDeadLetterBatch({ queue: 'al-ummah-now-dlq-qa', messages: [queueMessage('old', videoMessage())] }, { NOTIFICATIONS_DB: db, ENVIRONMENT: 'qa' }, logger, now - DEAD_LETTER_RETENTION_MS - 1);
    await processDeadLetterBatch({ queue: 'al-ummah-now-dlq-qa', messages: [queueMessage('new', videoMessage())] }, { NOTIFICATIONS_DB: db, ENVIRONMENT: 'qa' }, logger, now - 1000);
    await runScheduled(env(db), now);
    expect((await listDeadLetters(db)).map((r) => r.id)).toEqual(['new']);
  });
});

describe('dead letters on the jobs dashboard', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  function setup() {
    const posts: Array<{ events?: Array<{ action?: Record<string, unknown> }> }> = [];
    global.fetch = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      posts.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 202 });
    }) as typeof fetch;
    const jobs: JobsQueueMessage[] = [];
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };
    const env = {
      MESSAGE_QUEUE: { send: jest.fn().mockResolvedValue(undefined) },
      JOBS_QUEUE: { send: async (m: JobsQueueMessage) => void jobs.push(m) },
      NOTIFICATIONS_DB: createSqliteD1(),
      ENVIRONMENT: 'qa',
      LOG_LEVEL: 'error',
      INTERNAL_API_KEY: 'secret',
      ERRORS_INGEST_URL: 'https://admin.api.qa.example/internal/errors',
    } as unknown as QueueEnvironment;
    const die = async (queue: string, id: string, body: unknown) => {
      await worker.queue({ queue, messages: [queueMessage(id, body)] } as never, env, ctx);
      await Promise.all(pending);
    };
    const sent = () => jobs.flatMap((m) => (m.type === 'event' ? [m.event.job] : []));
    return { env, ctx, pending, posts, die, sent, jobs };
  }

  it('is a DLQ job with the message to replay, closed once it is replayed', async () => {
    const t = setup();
    await t.die('al-ummah-now-dlq-qa', 'q-1', videoMessage({ failureReason: 'someone@example.com refused' }));
    expect(t.sent()).toEqual([expect.objectContaining({ id: 'dead_letter:q-1', pipeline: 'events', state: 'dlq', reason: 'gave_up', ref: { id: 'q-1' } })]);
    expect(JSON.stringify(t.jobs)).not.toContain('someone@example.com');
    await handleDeadLetterRequest(new Request('https://p/dlq/replay', { method: 'POST', headers: { 'X-API-Key': 'secret' }, body: JSON.stringify({ id: 'q-1' }) }), new URL('https://p/dlq/replay'), t.env, logger, t.ctx);
    expect(t.sent()[1]).toEqual(expect.objectContaining({ id: 'dead_letter:q-1', state: 'skipped', reason: 'replayed' }));
  });

  it('takes the transcode queue’s dead letters: the video, its pipeline, and Transcode again as the retry', async () => {
    const t = setup();
    await t.die('al-ummah-now-transcode-dlq-qa', 'q-t', { kind: 'transcode', videoId: 'v1', jobId: 'j1', source: 'https://storage.example/secret?token=abc' });
    await t.die('al-ummah-now-transcode-dlq-qa', 'q-a', { kind: 'audio_track', videoId: 'v2', trackId: 't1', jobId: 'j2' });
    const rows = await listDeadLetters(t.env.NOTIFICATIONS_DB!);
    expect(rows.map((r) => [r.source, r.type_name]).sort()).toEqual([['transcode', 'audio_track'], ['transcode', 'transcode']]);
    expect(t.sent()).toEqual([
      expect.objectContaining({ id: 'dead_letter:q-t', pipeline: 'media', item: { kind: 'video', id: 'v1' }, ref: { videoId: 'v1' } }),
      expect.objectContaining({ id: 'dead_letter:q-a', pipeline: 'dub', item: { kind: 'video', id: 'v2' }, ref: {} }),
    ]);
    const actions = t.posts.flatMap((p) => p.events ?? []).map((e) => e.action!);
    expect(actions[0]).toEqual(expect.objectContaining({ key: 'dlq:q-t', itemUrl: '/videos/v1', retry: { kind: 'service', service: 'api-videos', path: '/internal/media/retry', body: { videoId: 'v1' } } }));
    expect(actions[1]).not.toHaveProperty('retry');
    expect(JSON.stringify([t.jobs, t.posts])).not.toContain('token=abc');
    expect(await replayDeadLetter(t.env.NOTIFICATIONS_DB!, t.env.MESSAGE_QUEUE, 'q-t')).toEqual(expect.objectContaining({ status: 'not_replayable' }));
  });

  it('leaves out a Contact us email: its own page counts it', async () => {
    const t = setup();
    await t.die('al-ummah-now-dlq-qa', 'q-c', { id: 'contact-ack-1', type: 'contact_mail', job: { messageId: 'cm1' } });
    expect(t.sent()).toEqual([]);
  });

  it('reads the job tables a batch changes, and none for views and likes', () => {
    const of = (...types: MessageType[]) => jobSourcesOf({ queue: 'al-ummah-now-videos', messages: types.map((type) => ({ body: { type } })) });
    expect(of(MessageType.VideoView)).toEqual([]);
    expect(of(MessageType.CaptionJob, MessageType.VideoView)).toEqual(['search']);
    expect(of(MessageType.ModerationScan, MessageType.SocialDelivery).sort()).toEqual(['reports', 'search']);
    expect(jobSourcesOf({ queue: 'al-ummah-now-dlq', messages: [{ body: { type: MessageType.ModerationScan } }] })).toEqual([]);
  });
});

describe('dead letters flag the admin Errors page', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  it('reports a needs-action item with a Replay action, and resolves it when replayed', async () => {
    const posts: Array<{ url: string; key: string | null; body: { events?: Array<{ kind: string; action?: Record<string, unknown> }>; resolved?: Array<{ key: string }> } }> = [];
    global.fetch = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      posts.push({ url: String(url), key: new Headers(init?.headers).get('X-API-Key'), body: JSON.parse(String(init?.body)) });
      return new Response(null, { status: 202 });
    }) as typeof fetch;
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };
    const db = createSqliteD1();
    const e = {
      MESSAGE_QUEUE: { send: jest.fn().mockResolvedValue(undefined) },
      NOTIFICATIONS_DB: db,
      ENVIRONMENT: 'qa',
      LOG_LEVEL: 'error',
      INTERNAL_API_KEY: 'secret',
      ERRORS_INGEST_URL: 'https://admin.api.qa.example/internal/errors',
    } as unknown as QueueEnvironment;

    await worker.queue({ queue: 'al-ummah-now-dlq-qa', messages: [queueMessage('q-9', videoMessage({ failureReason: 'D1 down' }), 4)] } as never, e, ctx);
    await Promise.all(pending);
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe('https://admin.api.qa.example/internal/errors');
    expect(posts[0].key).toBe('secret');
    const event = posts[0].body.events![0];
    expect(event.kind).toBe('action');
    expect(event.action).toEqual(
      expect.objectContaining({
        key: 'dlq:q-9',
        source: 'dlq',
        retry: { kind: 'service', service: 'processor', path: '/dlq/replay', body: { id: 'q-9' } },
        retryLabel: 'Replay message',
      })
    );

    const res = await handleDeadLetterRequest(
      new Request('https://p/dlq/replay', { method: 'POST', headers: { 'X-API-Key': 'secret' }, body: JSON.stringify({ id: 'q-9' }) }),
      new URL('https://p/dlq/replay'),
      e,
      logger,
      ctx
    );
    expect(res.status).toBe(200);
    await Promise.all(pending);
    expect(posts[1].body.resolved).toEqual([{ key: 'dlq:q-9' }]);
  });

  it('flags an admin job dead letter with a link to the job, never a Replay that cannot run it', async () => {
    const posts: Array<{ events?: Array<{ message?: string; action?: Record<string, unknown> }> }> = [];
    global.fetch = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      posts.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 202 });
    }) as typeof fetch;
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };
    const e = {
      NOTIFICATIONS_DB: createSqliteD1(),
      ENVIRONMENT: 'qa',
      LOG_LEVEL: 'error',
      INTERNAL_API_KEY: 'secret',
      ERRORS_INGEST_URL: 'https://admin.api.qa.example/internal/errors',
    } as unknown as QueueEnvironment;
    const body = { id: 'm-job', type: MessageType.AdminJob, timestamp: 1, payload: { jobId: 'job-123' } };
    await worker.queue({ queue: 'al-ummah-now-dlq-qa', messages: [queueMessage('q-j1', body as never, 1)] } as never, e, ctx);
    await Promise.all(pending);
    expect(posts).toHaveLength(1);
    const event = posts[0].events![0];
    expect(event.action).toEqual(expect.objectContaining({ key: 'dlq:q-j1', itemType: 'admin-job', itemId: 'job-123', itemUrl: '/jobs/job-123' }));
    expect(event.action).not.toHaveProperty('retry');
    // The DLQ delivery's own count (1) is not how often the job ran
    expect(event.message).not.toMatch(/Gave up after 1 attempts/);
  });

  it('stores a Contact us mail failure without a second item (admin-api flags it with its own Retry)', async () => {
    const fetchMock = jest.fn(async () => new Response(null, { status: 202 }));
    global.fetch = fetchMock as unknown as typeof fetch;
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };
    const e = {
      NOTIFICATIONS_DB: createSqliteD1(),
      ENVIRONMENT: 'qa',
      LOG_LEVEL: 'error',
      INTERNAL_API_KEY: 'secret',
      ERRORS_INGEST_URL: 'https://admin.api.qa.example/internal/errors',
    } as unknown as QueueEnvironment;
    const body = { id: 'contact-ack-cm1', type: 'contact_mail', failureReason: 'refused', job: { v: 1, kind: 'ack', messageId: 'cm1' } };
    await worker.queue({ queue: 'al-ummah-now-dlq-qa', messages: [queueMessage('q-c1', body as never, 1)] } as never, e, ctx);
    await Promise.all(pending);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('stores a playlist-add dead letter without a second item (api-videos flags it with its own Retry)', async () => {
    const fetchMock = jest.fn(async () => new Response(null, { status: 202 }));
    global.fetch = fetchMock as unknown as typeof fetch;
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };
    const db = createSqliteD1();
    const e = {
      NOTIFICATIONS_DB: db,
      ENVIRONMENT: 'qa',
      LOG_LEVEL: 'error',
      INTERNAL_API_KEY: 'secret',
      ERRORS_INGEST_URL: 'https://admin.api.qa.example/internal/errors',
    } as unknown as QueueEnvironment;
    const body = { kind: 'playlist-add', videoId: 'v1', playlistId: 'p1', loopId: 'l1' };
    await worker.queue({ queue: 'al-ummah-now-dlq-qa', messages: [queueMessage('q-pa1', body as never, 6)] } as never, e, ctx);
    await Promise.all(pending);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('answers only /health without the internal key', async () => {
    const e = { ENVIRONMENT: 'qa', LOG_LEVEL: 'error', INTERNAL_API_KEY: 'secret' } as unknown as QueueEnvironment;
    const get = async (path: string, key?: string) => (await worker.fetch(new Request(`https://processor.internal${path}`, { headers: key ? { 'X-API-Key': key } : {} }), e, { waitUntil: () => undefined })).status;
    const post = async (path: string) => (await worker.fetch(new Request(`https://processor.internal${path}`, { method: 'POST', body: '{}' }), e, { waitUntil: () => undefined })).status;
    for (const path of ['/', '/queue/status', '/dlq', '/anything']) {
      expect([path, await get(path)]).toEqual([path, 401]);
      expect([path, await get(path, 'wrong1')]).toEqual([path, 401]);
    }
    for (const path of ['/dlq/replay', '/internal/quran/sync', '/internal/review-alerts/x', '/internal/push-devices', '/internal/staff-alerts', '/internal/translate', '/internal/captions/claim', '/internal/search/transcript']) {
      expect([path, await post(path)]).toEqual([path, 401]);
    }
    expect(await get('/queue/status', 'secret')).toBe(200);
    expect(await get('/anything', 'secret')).toBe(404);
    expect(await get('/health')).not.toBe(401);
  });

  it('answers a crash of the fetch handler with a reference, not the error', async () => {
    global.fetch = jest.fn(async () => new Response(null, { status: 202 })) as typeof fetch;
    const res = await worker.fetch(new Request('https://processor.internal/health'), null as unknown as QueueEnvironment, { waitUntil: () => undefined });
    expect(res.status).toBe(500);
    const body = (await res.json()) as { reference: string; error: string };
    expect(body.reference).toMatch(/^ERR-/);
    expect(JSON.stringify(body)).not.toMatch(/TypeError|Cannot read/);
  });
});
