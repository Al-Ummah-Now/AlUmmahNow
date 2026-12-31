/**
 * Pre-publication review consumer (docs/specs/VIDEO-REVIEW.md §4) against the real reports D1
 * schema (admin-api migrations, node:sqlite) with the FIXTURE provider. Nothing here calls a model:
 * the Workers AI provider refuses to be built under test (asserted below).
 */
import { createLogger } from '@al-ummah/logger';
import { DEFAULT_VIDEO_REVIEW_SETTINGS, MessageType, normaliseVideoReviewSettings, type VideoReviewScanPayload } from '@al-ummah/shared-types';
import { brandOf } from '@al-ummah/tenancy';
import { handleImageReviewScan, handleVideoReviewAppeal, handleVideoReviewScan, holdDeadReview, MAX_CONTINUATIONS, type ReviewConsumerEnv } from '../review/consumer';
import { parseTextPolicy, textPolicyInput } from '../text-check/rules';
import { firstAnswer } from './text-check-answers';
import { fetchReviewImage } from '../review/pipeline';
import { FixtureModerationProvider, ProviderError, UnreadableAnswer, usedTokens, WorkersAiModerationProvider, assertRealAiAllowed } from '../review/provider';
import { createSqliteD1, REPORTS_MIGRATIONS_DIR } from './sqlite-d1';

const logger = createLogger('processor-test', { logLevel: 'error' });
const NOW = Date.parse('2026-11-13T12:00:00Z');
const MANIFEST = 'review/v1/rev1/manifest.json';

/** A media bucket with a manifest of `frames` frames every 2 s and one audio chunk. */
function media(frames = 30) {
  const store = new Map<string, { body: string; contentType: string }>();
  const manifest = {
    videoId: 'v1', rev: 'rev1', durationMs: frames * 2000, capped: false, createdAt: 'x',
    frames: Array.from({ length: frames }, (_, i) => ({ key: `review/v1/rev1/frames/${i * 2000}.jpg`, atMs: i * 2000, sceneCut: false })),
    audio: [{ key: 'review/v1/rev1/audio/0.mp3', startMs: 0, endMs: frames * 2000 }],
  };
  store.set(MANIFEST, { body: JSON.stringify(manifest), contentType: 'application/json' });
  for (const f of manifest.frames) store.set(f.key, { body: 'jpegbytes', contentType: 'image/jpeg' });
  store.set('review/v1/rev1/audio/0.mp3', { body: 'mp3bytes', contentType: 'audio/mpeg' });
  return {
    store,
    async get(key: string) {
      const o = store.get(key);
      if (!o) return null;
      return { text: async () => o.body, arrayBuffer: async () => new TextEncoder().encode(o.body).buffer as ArrayBuffer, httpMetadata: { contentType: o.contentType } };
    },
    async put(key: string, value: string) {
      store.set(key, { body: value, contentType: 'application/json' });
    },
    async delete(key: string) {
      store.delete(key);
    },
  };
}

function setup(opts: { budgetUsd?: number; frames?: number; videosStatus?: number } = {}) {
  const db = createSqliteD1(REPORTS_MIGRATIONS_DIR);
  const outcomes: Array<{ url: string; body: any }> = [];
  const sent: any[] = [];
  const queued: any[] = [];
  const adminAlerts: any[] = [];
  const env: ReviewConsumerEnv = {
    REPORTS_DB: db,
    REVIEW_MEDIA: media(opts.frames),
    VIDEOS: {
      fetch: async (url: RequestInfo, init?: RequestInit) => {
        outcomes.push({ url: String(url), body: JSON.parse(String(init?.body)) });
        return new Response('{}', { status: opts.videosStatus ?? 200 });
      },
    },
    INTERNAL_API_KEY: 'k',
    MESSAGE_QUEUE: { send: async (m: unknown) => void sent.push(m) },
    MODERATION_QUEUE: { send: async (m: any, options?: { delaySeconds?: number }) => void queued.push({ ...m, options }) },
    REVIEW_ALERTS_QUEUE: { send: async (m) => void adminAlerts.push(m.payload) },
    REVIEW_PROVIDER: 'fixture',
    VIDEO_REVIEW_ALLOWED: 'true',
  };
  const settings = normaliseVideoReviewSettings({ ...DEFAULT_VIDEO_REVIEW_SETTINGS, mode: 'enforce', ...(opts.budgetUsd !== undefined ? { dailyBudgetUsd: opts.budgetUsd } : {}) });
  const payload = (title: string, extra: Partial<VideoReviewScanPayload> = {}): VideoReviewScanPayload => ({
    videoId: 'v1', reviewId: 'r1', channelId: 'ch1', ownerId: 'u1', timing: 'pre', mode: 'enforce',
    metadataText: title, manifestKey: MANIFEST, trigger: 'upload', settings, queuedAt: new Date(NOW).toISOString(), ...extra,
  });
  const row = () => db.raw.prepare('SELECT * FROM content_reviews WHERE id = ?').get('r1') as Record<string, any>;
  const findings = () => db.raw.prepare('SELECT * FROM content_review_findings ORDER BY score DESC').all() as Array<Record<string, any>>;
  /** One queue run with time for `steps` steps */
  const run = (p: VideoReviewScanPayload, steps: number) => handleVideoReviewScan(p, env, logger, { lastAttempt: false, now: NOW, shouldStop: () => steps-- <= 0 });
  /** Runs until no further one is queued */
  const toTheEnd = async (first: VideoReviewScanPayload, steps: number) => {
    let last = await run(first, steps);
    let runs = 1;
    for (let next = queued.shift(); next; next = queued.shift(), runs++) last = await run(next.payload, steps);
    return { last, runs };
  };
  const files = () => [...(env.REVIEW_MEDIA as unknown as ReturnType<typeof media>).store.keys()].filter((k) => k.includes('progress'));
  return { db, env, outcomes, sent, queued, adminAlerts, payload, row, findings, run, toTheEnd, files };
}

describe('the automated check', () => {
  it('a live stream recording (VR9): a livestream row, the outcome goes to the stream, NSFW still holds', async () => {
    const t = setup();
    const r = await handleVideoReviewScan(t.payload('Live [review-fixture:nsfw_frame@42000]', { videoId: 'st1', timing: 'post', trigger: 'live_vod', subject: 'livestream' }), t.env, logger, { lastAttempt: false, now: NOW });
    expect(r.route).toBe('hold');
    expect(t.outcomes).toHaveLength(1);
    expect(t.outcomes[0].url).toBe('https://videos.internal/internal/review/livestream/st1/outcome');
    expect(t.outcomes[0].body.routing.nsfw).toBe(true);
    const row = t.row();
    expect(row.subject_type).toBe('livestream');
    expect(row.subject_id).toBe('st1');
    expect(row.timing).toBe('post');
    expect(row.trigger).toBe('live_vod');
  });

  it('a clean recording stays in post-hoc review (the row), never sent to the video route', async () => {
    const t = setup();
    await handleVideoReviewScan(t.payload('Live [review-fixture:clean]', { videoId: 'st1', timing: 'post', trigger: 'live_vod', subject: 'livestream' }), t.env, logger, { lastAttempt: false, now: NOW });
    expect(t.outcomes[0].url).toContain('/internal/review/livestream/st1/outcome');
    expect(t.row().status).toBe('post_review');
  });

  it('clean: approved, the outcome reaches api-videos, media purge scheduled (VR12)', async () => {
    const t = setup();
    const r = await handleVideoReviewScan(t.payload('A talk [review-fixture:clean]'), t.env, logger, { lastAttempt: false, now: NOW });
    expect(r).toEqual({ status: 'done', route: 'approve' });
    expect(t.outcomes).toHaveLength(1);
    expect(t.outcomes[0].url).toContain('/internal/review/v1/outcome');
    expect(t.outcomes[0].body.routing.route).toBe('approve');
    const row = t.row();
    expect(row.status).toBe('approved');
    expect(row.media_purge_after).toBe('2026-12-13T12:00:00.000Z');
    expect(row.partial).toBe(0);
    expect(t.sent.filter((m) => m.type === MessageType.NotificationCreate)).toHaveLength(0);
  });

  it('a text whose check cannot be read is tried again, then goes to a person; the log says what the replies looked like', async () => {
    const t = setup();
    const unread = new UnreadableAnswer('Text check returned an unreadable verdict', true);
    unread.shape = { finish: 'length', kind: 'text', json: 'broken', length: 900, outputUnits: 700, starts: 'brace', ends: 'letter' };
    const policy = jest.spyOn(FixtureModerationProvider.prototype, 'policyText').mockRejectedValue(unread);
    const [warn, error] = [jest.spyOn(logger, 'warn').mockImplementation(() => undefined), jest.spyOn(logger, 'error').mockImplementation(() => undefined)];
    const scan = (lastAttempt: boolean) => handleVideoReviewScan(t.payload('A talk [review-fixture:clean]', { manifestKey: undefined }), t.env, logger, { lastAttempt, now: NOW });
    try {
      expect((await scan(false)).status).toBe('retry');
      expect(warn).toHaveBeenCalledWith('[Review] Check failed, will retry', { videoId: 'v1', error: unread.message, reply: unread.shape });
      expect(await scan(true)).toEqual({ status: 'done', route: 'hold' });
      expect(t.row()).toMatchObject({ status: 'in_review', hold_cause: 'check_failed' });
      expect(error).toHaveBeenCalledWith('[Review] Parts of the check failed for good; a person decides', expect.objectContaining({ parts: 'metadata', error: unread.message, reply: unread.shape }));
    } finally {
      for (const spy of [policy, warn, error]) spy.mockRestore();
    }
  });

  it('a hold that api-videos does not apply alerts nobody', async () => {
    const t = setup({ videosStatus: 409 });
    t.db.raw.prepare('INSERT INTO review_alert_subscribers (user_id, senior, created_at, updated_at) VALUES (?, ?, ?, ?)').run('rev1', 0, 'x', 'x');
    const r = await handleVideoReviewScan(t.payload('Clip [review-fixture:nsfw_frame@42000]'), t.env, logger, { lastAttempt: false, now: NOW });
    expect(r).toEqual({ status: 'done', route: 'hold' });
    expect(t.sent).toHaveLength(0);
    expect(t.adminAlerts).toEqual([]);
  });

  it('an item deleted while it was checked ends the check: no retry, nobody alerted', async () => {
    const t = setup({ videosStatus: 404 });
    t.db.raw.prepare('INSERT INTO review_alert_subscribers (user_id, senior, created_at, updated_at) VALUES (?, ?, ?, ?)').run('rev1', 0, 'x', 'x');
    const scan = () => handleVideoReviewScan(t.payload('Clip [review-fixture:nsfw_frame@42000]'), t.env, logger, { lastAttempt: false, now: NOW });
    expect(await scan()).toEqual({ status: 'done', route: 'hold' });
    // A redelivery of the stored result ends too
    expect(await scan()).toEqual({ status: 'done', route: 'hold' });
    expect(t.outcomes).toHaveLength(2);
    expect(t.sent).toHaveLength(0);
    expect(t.adminAlerts).toEqual([]);
  });

  it('an outcome api-videos refuses is retried, and every attempt logs why', async () => {
    const t = setup({ videosStatus: 503 });
    const warn = jest.spyOn(logger, 'warn');
    const scan = () => handleVideoReviewScan(t.payload('A talk [review-fixture:clean]'), t.env, logger, { lastAttempt: false, now: NOW });
    expect((await scan()).status).toBe('retry');
    expect((await scan()).status).toBe('retry');
    const logged = warn.mock.calls.filter(([message]) => message === '[Review] Outcome not delivered, will retry');
    warn.mockRestore();
    expect(logged).toHaveLength(2);
    expect(logged[0]?.[1]).toEqual({ videoId: 'v1', reviewId: 'r1', error: 'outcome not applied (503)' });
  });

  it('a hold is queued for the Admin app alerts; an escalation is not, and a queue that is down changes nothing', async () => {
    const t = setup();
    await handleVideoReviewScan(t.payload('Clip [review-fixture:nsfw_frame@42000]'), t.env, logger, { lastAttempt: false, now: NOW });
    expect(t.adminAlerts).toEqual([{ event: 'held', reviewId: 'r1', videoId: 'v1', reason: 'nsfw', at: expect.any(Number) }]);
    const minor = setup();
    const seen = jest.spyOn(FixtureModerationProvider.prototype, 'reviewImage').mockResolvedValue({ category: 'sexual', score: 0.9, minorPresent: 0.9, rationale: 'x' });
    const escalated = await handleVideoReviewScan(minor.payload('Clip [review-fixture:nsfw_frame@42000]'), minor.env, logger, { lastAttempt: false, now: NOW });
    seen.mockRestore();
    expect([escalated.route, minor.row().escalate]).toEqual(['hold', 1]);
    expect(minor.adminAlerts).toEqual([]);
    const down = setup();
    down.env.REVIEW_ALERTS_QUEUE = { send: async () => { throw new Error('queue down'); } };
    expect(await handleVideoReviewScan(down.payload('Clip [review-fixture:nsfw_frame@42000]'), down.env, logger, { lastAttempt: false, now: NOW })).toEqual({ status: 'done', route: 'hold' });
  });

  it('an NSFW frame holds with its timestamp, and reviewers are alerted (VR2, VR6)', async () => {
    const t = setup();
    t.db.raw.prepare('INSERT INTO review_alert_subscribers (user_id, senior, created_at, updated_at) VALUES (?, ?, ?, ?)').run('rev1', 0, 'x', 'x');
    t.db.raw.prepare('INSERT INTO review_alert_subscribers (user_id, senior, created_at, updated_at) VALUES (?, ?, ?, ?)').run('owner', 1, 'x', 'x');
    const r = await handleVideoReviewScan(t.payload('Clip [review-fixture:nsfw_frame@42000]'), t.env, logger, { lastAttempt: false, now: NOW });
    expect(r.route).toBe('hold');
    const row = t.row();
    expect(row.status).toBe('in_review');
    expect(row.nsfw).toBe(1);
    expect(row.hold_cause).toBe('nsfw');
    expect(row.sla_due_at).toBeTruthy();
    expect(row.media_purge_after).toBeNull();
    const top = t.findings()[0];
    expect(top.source).toBe('frame');
    expect(top.category).toBe('sexual');
    expect(Math.abs(top.at_ms - 42000)).toBeLessThanOrEqual(2000);
    expect(top.media_key).toContain('/frames/');
    const alerts = t.sent.filter((m) => m.type === MessageType.NotificationCreate).map((m) => m.payload);
    expect(alerts.map((a) => a.recipientUserId).sort()).toEqual(['owner', 'rev1']);
    expect(alerts[0].notificationKey).toBe('reviewNeeded');
  });

  it('the live admin queue is told of the review, not of its video (every admin gets it)', async () => {
    const t = setup();
    const broadcasts: any[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      broadcasts.push(...JSON.parse(String(init?.body)).items);
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    try {
      await handleVideoReviewScan(t.payload('Clip [review-fixture:nsfw_frame@42000]'), { ...t.env, WEBSOCKET_URL: 'https://realtime.test' }, logger, { lastAttempt: false, now: NOW });
    } finally {
      globalThis.fetch = real;
    }
    const events = broadcasts.filter((b) => b.channel === 'admin:moderation').flatMap((b) => b.message.data.events);
    expect(events).toEqual([expect.objectContaining({ kind: 'review_needed', key: 'review:r1', reviewId: 'r1' })]);
    expect(JSON.stringify(events)).not.toContain('v1');
  });

  it('explicit Arabic speech holds as NSFW (explicit language counts)', async () => {
    const t = setup();
    const r = await handleVideoReviewScan(t.payload('درس [review-fixture:explicit_ar_transcript]'), t.env, logger, { lastAttempt: false, now: NOW });
    expect(r.route).toBe('hold');
    expect(t.row().nsfw).toBe(1);
    expect(t.findings().some((f) => f.source === 'transcript' && f.category === 'sexual_explicit_language' && typeof f.text === 'string')).toBe(true);
    // VR11: the transcript is kept for the creator's opt-in caption draft
    expect(t.env.REVIEW_MEDIA && (t.env.REVIEW_MEDIA as any).store.has('review/v1/rev1/transcript.json')).toBe(true);
  });

  it('high-risk metadata: held in enforce, approved in enforce_nsfw', async () => {
    const a = setup();
    expect((await handleVideoReviewScan(a.payload('Title [review-fixture:high_risk_metadata]'), a.env, logger, { lastAttempt: false, now: NOW })).route).toBe('hold');
    expect(a.row().hold_cause).toBe('risk');
    const b = setup();
    expect((await handleVideoReviewScan(b.payload('Title [review-fixture:high_risk_metadata]', { mode: 'enforce_nsfw' }), b.env, logger, { lastAttempt: false, now: NOW })).route).toBe('approve');
  });

  it('provider down: retried, then held as check_failed on the last attempt (never approved)', async () => {
    const t = setup();
    const first = await handleVideoReviewScan(t.payload('x [review-fixture:provider_down]'), t.env, logger, { lastAttempt: false, now: NOW });
    expect(first.status).toBe('retry');
    expect(t.outcomes).toHaveLength(0);
    const last = await handleVideoReviewScan(t.payload('x [review-fixture:provider_down]'), t.env, logger, { lastAttempt: true, now: NOW });
    expect(last.route).toBe('hold');
    expect(t.row().hold_cause).toBe('check_failed');
    expect(t.outcomes[0].body.routing.route).toBe('hold');
  });

  it('no review media: partial, held for a person', async () => {
    const t = setup();
    await handleVideoReviewScan(t.payload('clean title', { manifestKey: undefined }), t.env, logger, { lastAttempt: false, now: NOW });
    expect(t.row().partial).toBe(1);
    expect(t.row().hold_cause).toBe('check_failed');
  });

  it('a metadata edit checks text only and is never partial', async () => {
    const t = setup();
    const r = await handleVideoReviewScan(t.payload('new title', { trigger: 'metadata_edit' }), t.env, logger, { lastAttempt: false, now: NOW });
    expect(r.route).toBe('approve');
    expect(t.row().partial).toBe(0);
  });

  it('shadow: recorded as it would have been routed; api-videos never hears of it', async () => {
    const t = setup();
    const r = await handleVideoReviewScan(t.payload('Clip [review-fixture:nsfw_frame@4000]', { mode: 'shadow' }), t.env, logger, { lastAttempt: false, now: NOW });
    expect(r.route).toBe('hold');
    expect(t.row().status).toBe('shadow');
    expect(t.row().route).toBe('hold');
    expect(t.outcomes).toHaveLength(0);
    expect(t.sent).toHaveLength(0);
  });

  it('budget stop (VR14): held for a person without calling a model', async () => {
    const t = setup({ budgetUsd: 0 });
    // Spend something today so the reservation is refused at a $0 cap
    t.db.raw.prepare("INSERT INTO ai_budget_daily (day, feature, reserved) VALUES ('2026-11-13', 'video_review', 1)").run();
    const r = await handleVideoReviewScan(t.payload('clean'), t.env, logger, { lastAttempt: false, now: NOW });
    expect(r.route).toBe('hold');
    expect(t.row().hold_cause).toBe('budget');
  });

  it('a redelivered scan re-sends the stored outcome without checking again', async () => {
    const t = setup();
    await handleVideoReviewScan(t.payload('clean'), t.env, logger, { lastAttempt: false, now: NOW });
    const checkedAt = t.row().checked_at;
    await handleVideoReviewScan(t.payload('clean'), t.env, logger, { lastAttempt: false, now: NOW + 60_000 });
    expect(t.outcomes).toHaveLength(2);
    expect(t.row().checked_at).toBe(checkedAt);
  });

  it('api-videos unreachable: retried (the result is kept, the models are not called again)', async () => {
    const t = setup({ videosStatus: 503 });
    expect((await handleVideoReviewScan(t.payload('clean'), t.env, logger, { lastAttempt: false, now: NOW })).status).toBe('retry');
    expect(t.row().route).toBe('approve');
  });

  it('never runs where review is not allowed (QA, stage)', async () => {
    const t = setup();
    const r = await handleVideoReviewScan(t.payload('clean'), { ...t.env, VIDEO_REVIEW_ALLOWED: 'false', REVIEW_PROVIDER: undefined }, logger, { lastAttempt: false, now: NOW });
    expect(r).toEqual({ status: 'done' });
    expect(t.row()).toBeUndefined();
  });
});

describe('a check longer than one queue run', () => {
  afterEach(() => jest.restoreAllMocks());
  const PROGRESS = 'review/v1/rev1/progress-r1.json';

  it('goes on in new messages, pays for nothing twice, and ends as one run would have', async () => {
    const whole = setup();
    await handleVideoReviewScan(whole.payload('Clip [review-fixture:nsfw_frame@42000]'), whole.env, logger, { lastAttempt: false, now: NOW });
    const names = ['screenImages', 'reviewImage', 'transcribe', 'guardText', 'policyText'] as const;
    const spies = names.map((name) => jest.spyOn(FixtureModerationProvider.prototype, name as any));
    const t = setup();
    const { last, runs } = await t.toTheEnd(t.payload('Clip [review-fixture:nsfw_frame@42000]'), 2);
    expect(last).toEqual({ status: 'done', route: 'hold' });
    expect(runs).toBeGreaterThan(4);
    // 30 frames in 8 calls, the flagged frames once each, one audio chunk, two texts (the guard hears speech only)
    expect(spies.map((s) => s.mock.calls.length)).toEqual([8, 3, 1, 1, 2]);
    const plain = (rows: Array<Record<string, any>>) => rows.map((r) => ({ ...r, id: null })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    expect(plain(t.findings())).toEqual(plain(whole.findings()));
    expect(t.outcomes).toHaveLength(1);
    expect(t.files()).toEqual([]);
  });

  it('the next run is a message of its own, counted, and until then the review stays on checking', async () => {
    const t = setup();
    expect(await t.run(t.payload('A talk'), 3)).toEqual({ status: 'continued' });
    expect(t.queued).toEqual([expect.objectContaining({ type: MessageType.VideoReviewScan, payload: { ...t.payload('A talk'), continuation: 1 }, options: { delaySeconds: 0 } })]);
    expect([t.row().status, t.row().checked_at, t.outcomes.length]).toEqual(['checking', null, 0]);
    // Under the prefix the media purge empties
    expect(t.files()).toEqual([PROGRESS]);
  });

  it('after too many runs a person decides', async () => {
    const t = setup();
    expect(await t.run(t.payload('A talk', { continuation: MAX_CONTINUATIONS }), 3)).toEqual({ status: 'done', route: 'hold' });
    expect(t.row().hold_cause).toBe('check_failed');
    expect(t.outcomes[0].body.routing).toMatchObject({ route: 'hold', holdCause: 'check_failed' });
    expect([t.queued, t.files()]).toEqual([[], []]);
  });

  it('a call that fails after others worked goes on a minute later, from there', async () => {
    const t = setup();
    const heard = jest.spyOn(FixtureModerationProvider.prototype, 'transcribe').mockRejectedValueOnce(new ProviderError('3021: rate limiting', true, true));
    const screen = jest.spyOn(FixtureModerationProvider.prototype, 'screenImages');
    const { last } = await t.toTheEnd(t.payload('A talk'), 100);
    expect(last).toEqual({ status: 'done', route: 'approve' });
    expect([heard.mock.calls.length, screen.mock.calls.length]).toEqual([2, 8]);
  });

  it('a next run that cannot be queued is a retry, and the last attempt holds', async () => {
    const t = setup();
    t.env.MODERATION_QUEUE = { send: async () => { throw new Error('queue down'); } };
    expect((await t.run(t.payload('A talk'), 3)).status).toBe('retry');
    expect(t.files()).toEqual([PROGRESS]);
    expect(await handleVideoReviewScan(t.payload('A talk'), t.env, logger, { lastAttempt: true, now: NOW, shouldStop: () => true })).toEqual({ status: 'done', route: 'hold' });
    expect(t.row().hold_cause).toBe('check_failed');
  });

  it('a call that never answers ends after its time limit', async () => {
    const tick = setImmediate;
    jest.useFakeTimers();
    try {
      const t = setup();
      jest.spyOn(FixtureModerationProvider.prototype, 'policyText').mockImplementation(() => new Promise(() => undefined));
      const scan = handleVideoReviewScan(t.payload('A talk'), t.env, logger, { lastAttempt: true });
      // The title, then the speech: what one step could not do does not keep the others from being done
      let ended = false;
      void scan.finally(() => (ended = true));
      let minutes = 0;
      for (; !ended && minutes < 10; minutes++) {
        await jest.advanceTimersByTimeAsync(60_000);
        // Hashing a picture takes real time
        await new Promise((r) => tick(() => tick(r)));
      }
      expect(minutes).toBeLessThan(8);
      expect(await scan).toEqual({ status: 'done', route: 'hold' });
      expect(t.row().hold_cause).toBe('check_failed');
    } finally {
      jest.useRealTimers();
    }
  });

  it('an edited title is checked anew; other models start over', async () => {
    const t = setup();
    await t.run(t.payload('Old title'), 3);
    const policy = jest.spyOn(FixtureModerationProvider.prototype, 'policyText');
    const screen = jest.spyOn(FixtureModerationProvider.prototype, 'screenImages');
    await t.run(t.payload('New title'), 4);
    expect(policy.mock.calls[0]?.[0]).toBe('New title');
    expect(screen).toHaveBeenCalledTimes(3);
    const { settings } = t.payload('x');
    await t.run(t.payload('New title', { settings: { ...settings, models: { ...settings.models, frames: '@cf/other/model' } } }), 100);
    expect(screen).toHaveBeenCalledTimes(3 + 8);
  });

  it("a person's decision made meanwhile stands: the check ends", async () => {
    const t = setup();
    await t.run(t.payload('Clip [review-fixture:nsfw_frame@42000]'), 3);
    t.db.raw.prepare("UPDATE content_reviews SET status = 'approved', decision = 'approve', decided_at = 'x' WHERE id = 'r1'").run();
    expect(await t.run(t.queued.shift().payload, 100)).toEqual({ status: 'done' });
    expect([t.row().status, t.outcomes.length, t.files()]).toEqual(['approved', 0, []]);
  });

  it('an edited title is a row of its own: the full check goes on and keeps its result', async () => {
    const t = setup();
    const edit = { reviewId: 'e1', trigger: 'metadata_edit' as const, manifestKey: undefined };
    await t.run(t.payload('Clip [review-fixture:nsfw_frame@42000]'), 3);
    expect(await t.run(t.payload('New title', edit), 100)).toEqual({ status: 'done', route: 'approve' });
    expect(await t.run(t.queued.shift().payload, 100)).toEqual({ status: 'done', route: 'hold' });
    expect([t.row().status, t.row().nsfw]).toEqual(['in_review', 1]);
    expect(t.outcomes.map((o) => [o.body.reviewId, o.body.routing.route])).toEqual([['e1', 'approve'], ['r1', 'hold']]);
  });

  it('an edited title is checked although a person approved the video', async () => {
    const t = setup();
    await handleVideoReviewScan(t.payload('A talk'), t.env, logger, { lastAttempt: false, now: NOW });
    t.db.raw.prepare("UPDATE content_reviews SET status = 'approved', decision = 'approve', decided_at = 'x' WHERE id = 'r1'").run();
    const before = t.row();
    const edited = t.payload('New title [review-fixture:high_risk_metadata]', { reviewId: 'e1', trigger: 'metadata_edit', manifestKey: undefined });
    expect((await handleVideoReviewScan(edited, t.env, logger, { lastAttempt: false, now: NOW })).route).toBe('hold');
    expect(t.outcomes.at(-1)!.body.reviewId).toBe('e1');
    expect(t.row()).toEqual(before);
  });

  it('a held text that was edited again waits for nobody, also when its result is delivered twice', async () => {
    const t = setup({ videosStatus: 409 });
    const edited = t.payload('New title [review-fixture:high_risk_metadata]', { reviewId: 'e1', trigger: 'metadata_edit', manifestKey: undefined });
    const status = () => t.db.raw.prepare("SELECT status, sla_due_at FROM content_reviews WHERE id = 'e1'").get();
    await handleVideoReviewScan(edited, t.env, logger, { lastAttempt: false, now: NOW });
    expect(status()).toEqual({ status: 'shadow', sla_due_at: null });
    t.db.raw.prepare("UPDATE content_reviews SET status = 'in_review', sla_due_at = 'x' WHERE id = 'e1'").run();
    await handleVideoReviewScan(edited, t.env, logger, { lastAttempt: false, now: NOW });
    expect(status()).toEqual({ status: 'shadow', sla_due_at: null });
  });

  it('a title edit queued before edits had rows of their own does not end the check of the video itself', async () => {
    const t = setup();
    const post = { timing: 'post' as const };
    await t.run(t.payload('Clip [review-fixture:nsfw_frame@42000]', post), 3);
    expect((await t.run(t.payload('New title', { ...post, trigger: 'metadata_edit' }), 100))).toEqual({ status: 'done', route: 'approve' });
    expect(await t.run(t.queued.shift().payload, 100)).toEqual({ status: 'done', route: 'hold' });
    expect(t.row().nsfw).toBe(1);
  });
});

describe('a scan in the dead-letter queue', () => {
  const message = (payload: unknown, attempts = 1) => ({ body: { type: MessageType.VideoReviewScan, payload }, attempts, retry: jest.fn() });

  it('is held for a person, on the row and on the video, without a model call', async () => {
    const t = setup();
    await t.run(t.payload('A talk'), 3);
    const screen = jest.spyOn(FixtureModerationProvider.prototype, 'screenImages');
    expect(await holdDeadReview(message(t.payload('A talk')), t.env, logger)).toBe(false);
    expect(screen).not.toHaveBeenCalled();
    screen.mockRestore();
    expect([t.row().status, t.row().hold_cause]).toEqual(['in_review', 'check_failed']);
    expect(t.outcomes[0].body.routing.holdCause).toBe('check_failed');
    expect(t.files()).toEqual([]);
  });

  it('a check that had ended only delivers its result', async () => {
    const t = setup();
    await handleVideoReviewScan(t.payload('A talk'), t.env, logger, { lastAttempt: false, now: NOW });
    await holdDeadReview(message(t.payload('A talk')), t.env, logger);
    expect(t.outcomes.map((o) => o.body.routing.route)).toEqual(['approve', 'approve']);
  });

  it('waits while the videos API is down, then is only stored; other messages are left alone', async () => {
    const t = setup({ videosStatus: 503 });
    const early = message(t.payload('A talk'));
    expect(await holdDeadReview(early, t.env, logger)).toBe(true);
    expect(early.retry).toHaveBeenCalledWith({ delaySeconds: 300 });
    expect(await holdDeadReview(message(t.payload('A talk'), 6), t.env, logger)).toBe(false);
    expect(await holdDeadReview({ body: { type: MessageType.VideoView, payload: {} }, retry: jest.fn() }, t.env, logger)).toBe(false);
  });
});

describe('appeals', () => {
  it('opens an appeal row pointing at the rejected review', async () => {
    const t = setup();
    await handleVideoReviewScan(t.payload('Clip [review-fixture:nsfw_frame@42000]'), t.env, logger, { lastAttempt: false, now: NOW });
    await handleVideoReviewAppeal({ videoId: 'v1', reviewId: 'r1', appealReviewId: 'r2', ownerId: 'u1', message: 'It is a medical lecture', at: 'now' }, t.env, logger);
    const appeal = t.db.raw.prepare('SELECT * FROM content_reviews WHERE id = ?').get('r2') as Record<string, any>;
    expect(appeal.status).toBe('appealed');
    expect(appeal.appeal_of).toBe('r1');
    expect(appeal.appeal_message).toBe('It is a medical lecture');
  });

  it('is handled as the review it is about was, and so is an appeal of it; the live queue is told', async () => {
    const t = setup();
    const events: any[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      events.push(...JSON.parse(String(init?.body)).items.flatMap((i: any) => i.message.data.events));
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    const appeal = (reviewId: string, appealReviewId: string) => handleVideoReviewAppeal({ videoId: 'v1', reviewId, appealReviewId, ownerId: 'u1', message: 'Please look again', at: 'now' }, { ...t.env, WEBSOCKET_URL: 'https://realtime.test' }, logger);
    const marks = (id: string) => t.db.raw.prepare('SELECT escalate, nsfw FROM content_reviews WHERE id = ?').get(id) as Record<string, any>;
    try {
      await handleVideoReviewScan(t.payload('Clip'), t.env, logger, { lastAttempt: false, now: NOW });
      await appeal('r1', 'r2');
      expect({ ...marks('r2') }).toEqual({ escalate: 0, nsfw: 0 });
      t.db.raw.prepare("UPDATE content_reviews SET escalate = 1, nsfw = 1 WHERE id = 'r1'").run();
      await appeal('r1', 'r3');
      expect({ ...marks('r3') }).toEqual({ escalate: 1, nsfw: 1 });
      // An appeal of an appeal: the first review counts
      await appeal('r2', 'r4');
      expect({ ...marks('r4') }).toEqual({ escalate: 1, nsfw: 1 });
    } finally {
      globalThis.fetch = real;
    }
    expect(events.map((e) => [e.reviewId, e.escalated])).toEqual([['r2', false], ['r3', true], ['r4', true]]);
  });

  it('an appeal is queued for the Admin app alerts, the same one when the message comes again', async () => {
    const t = setup();
    await handleVideoReviewScan(t.payload('Clean clip'), t.env, logger, { lastAttempt: false, now: NOW });
    const appeal = { videoId: 'v1', reviewId: 'r1', appealReviewId: 'r2', ownerId: 'u1', message: 'm', at: '2026-11-13T12:05:00.000Z' };
    await handleVideoReviewAppeal(appeal, t.env, logger);
    await handleVideoReviewAppeal(appeal, t.env, logger);
    const alert = { event: 'held', reviewId: 'r2', videoId: 'v1', reason: 'appeal', at: Date.parse(appeal.at) };
    expect(t.adminAlerts).toEqual([alert, alert]);
  });
});

describe('no AI spend in tests', () => {
  it('the Workers AI provider refuses to be built under test, CI or E2E', () => {
    expect(() => new WorkersAiModerationProvider({ run: jest.fn() }, DEFAULT_VIDEO_REVIEW_SETTINGS.models, {})).toThrow(/Refusing to call Workers AI/);
    expect(() => assertRealAiAllowed({ CI: 'true' }, {})).toThrow();
    expect(() => assertRealAiAllowed({ E2E_ENV: 'local' }, {})).toThrow();
    expect(() => assertRealAiAllowed({}, {})).not.toThrow();
  });
});

describe('image review (VR16)', () => {
  const imagePayload = (images: string[], extra: Record<string, unknown> = {}) => ({
    subject: 'post' as const, subjectId: 'ch1/p1', reviewId: 'ir1', ownerId: 'u1', channelId: 'ch1', mode: 'enforce' as const,
    images, text: 'A post', settings: normaliseVideoReviewSettings({ mode: 'enforce' }), queuedAt: 'x', ...extra,
  });
  const imageRow = (t: ReturnType<typeof setup>) => t.db.raw.prepare('SELECT * FROM content_reviews WHERE id = ?').get('ir1') as Record<string, any>;

  it('a clean post image is approved; the outcome goes to the images route', async () => {
    const t = setup();
    const r = await handleImageReviewScan(imagePayload(['https://images.alummahnow.net/a.jpg']), t.env, logger, { lastAttempt: false, now: NOW });
    expect(r.route).toBe('approve');
    expect(t.outcomes[0].url).toContain('/internal/review/images/outcome');
    expect(t.outcomes[0].body).toMatchObject({ subject: 'post', subjectId: 'ch1/p1', result: 'approve' });
    expect(imageRow(t).subject_type).toBe('post');
  });

  it('an NSFW image holds the whole post for a person, and reviewers are alerted', async () => {
    const t = setup();
    t.db.raw.prepare('INSERT INTO review_alert_subscribers (user_id, senior, created_at, updated_at) VALUES (?, ?, ?, ?)').run('rev1', 0, 'x', 'x');
    const r = await handleImageReviewScan(imagePayload(['https://images.alummahnow.net/nsfw.jpg']), t.env, logger, { lastAttempt: false, now: NOW });
    expect(r.route).toBe('hold');
    expect(imageRow(t).nsfw).toBe(1);
    expect(t.outcomes[0].body.result).toBe('hold');
    expect(t.sent.filter((m) => m.type === MessageType.NotificationCreate)).toHaveLength(1);
    expect(t.adminAlerts).toMatchObject([{ event: 'held', reviewId: 'ir1', reason: 'nsfw' }]);
    const f = t.db.raw.prepare("SELECT * FROM content_review_findings WHERE review_id = 'ir1'").all() as Array<Record<string, any>>;
    expect(f[0].media_key).toBe('https://images.alummahnow.net/nsfw.jpg');
  });

  it('an avatar uses its own subject type; shadow records only', async () => {
    const t = setup();
    await handleImageReviewScan(imagePayload(['https://images.alummahnow.net/nsfw.jpg'], { subject: 'avatar', subjectId: 'ch1', mode: 'shadow', text: undefined }), t.env, logger, { lastAttempt: false, now: NOW });
    expect(imageRow(t).subject_type).toBe('avatar');
    expect(imageRow(t).status).toBe('shadow');
    expect(t.outcomes).toHaveLength(0);
  });

  const dead = (payload: unknown, attempts = 1) => ({ body: { type: MessageType.ImageReviewScan, payload }, attempts, retry: jest.fn() });

  it('in the dead-letter queue it is held for a person, without a model call', async () => {
    const t = setup();
    const look = jest.spyOn(FixtureModerationProvider.prototype, 'reviewImage');
    expect(await holdDeadReview(dead(imagePayload(['https://images.alummahnow.net/a.jpg'])), t.env, logger)).toBe(false);
    expect(look).not.toHaveBeenCalled();
    look.mockRestore();
    expect(imageRow(t)).toMatchObject({ status: 'in_review', route: 'hold', hold_cause: 'check_failed' });
    expect(t.outcomes[0].body).toMatchObject({ subject: 'post', result: 'hold' });
  });

  it('in the dead-letter queue it waits while the videos API is down', async () => {
    const t = setup({ videosStatus: 503 });
    const m = dead(imagePayload(['https://images.alummahnow.net/a.jpg']));
    expect(await holdDeadReview(m, t.env, logger)).toBe(true);
    expect(m.retry).toHaveBeenCalledWith({ delaySeconds: 300 });
  });

  it("a person's decision stands, before the check, during it and from the dead-letter queue", async () => {
    const t = setup();
    const decide = () => t.db.raw.exec("UPDATE content_reviews SET status = 'approved', decided_at = '2026-11-13T00:00:00Z', decided_by = 'admin1' WHERE id = 'ir1'");
    const p = imagePayload(['https://images.alummahnow.net/nsfw.jpg']);
    const look = jest.spyOn(FixtureModerationProvider.prototype, 'reviewImage').mockImplementationOnce(async () => {
      decide();
      return { category: 'sexual', score: 0.99, minorPresent: 0, rationale: '' };
    });
    await handleImageReviewScan(p, t.env, logger, { lastAttempt: false, now: NOW });
    look.mockRestore();
    await handleImageReviewScan(p, t.env, logger, { lastAttempt: false, now: NOW });
    await holdDeadReview(dead(p), t.env, logger);
    expect(imageRow(t).status).toBe('approved');
    expect(t.outcomes).toHaveLength(0);
  });

  const many = (n: number, bad?: number) => Array.from({ length: n }, (_, i) => `https://images.alummahnow.net/${i === bad ? 'nsfw' : 'p'}${i}.jpg`);
  /** Every run of a check, each one a message of its own */
  const checkAll = async (t: ReturnType<typeof setup>, first: ReturnType<typeof imagePayload>) => {
    let last = await handleImageReviewScan(first, t.env, logger, { lastAttempt: false, now: NOW });
    let runs = 1;
    for (let next = t.queued.shift(); next; next = t.queued.shift(), runs++) last = await handleImageReviewScan(next.payload, t.env, logger, { lastAttempt: false, now: NOW });
    return { last, runs };
  };

  it('every picture is checked, in groups of ten, with one result for all of them', async () => {
    const t = setup();
    const look = jest.spyOn(FixtureModerationProvider.prototype, 'reviewImage');
    const read = jest.spyOn(FixtureModerationProvider.prototype, 'policyText');
    const { last, runs } = await checkAll(t, imagePayload(many(25)));
    expect({ runs, route: last.route, pictures: look.mock.calls.length, texts: read.mock.calls.length }).toEqual({ runs: 3, route: 'approve', pictures: 25, texts: 1 });
    expect(t.outcomes.map((o) => o.body.result)).toEqual(['approve']);
    look.mockRestore();
    read.mockRestore();
  });

  it('one held group decides for the whole post, whichever it is', async () => {
    for (const bad of [0, 14, 24]) {
      const t = setup();
      const { last } = await checkAll(t, imagePayload(many(25, bad)));
      expect(last.route).toBe('hold');
      expect(t.outcomes.map((o) => o.body.result)).toEqual(['hold']);
      expect(imageRow(t)).toMatchObject({ hold_cause: 'nsfw', nsfw: 1 });
    }
  });

  it('a later group that fails for good holds the post, and what the earlier ones found still counts', async () => {
    const t = setup();
    await handleImageReviewScan(imagePayload(many(15, 3)), t.env, logger, { lastAttempt: false, now: NOW });
    const next = t.queued.shift();
    const down = jest.spyOn(FixtureModerationProvider.prototype, 'reviewImage').mockRejectedValue(new ProviderError('down', true));
    expect((await handleImageReviewScan(next.payload, t.env, logger, { lastAttempt: false, now: NOW })).status).toBe('retry');
    expect(t.outcomes).toHaveLength(0);
    await handleImageReviewScan(next.payload, t.env, logger, { lastAttempt: true, now: NOW });
    down.mockRestore();
    expect(t.outcomes.map((o) => o.body.result)).toEqual(['hold']);
    expect(imageRow(t)).toMatchObject({ hold_cause: 'nsfw', nsfw: 1, findings_count: 1 });
  });

  it('more pictures than a check looks at are for a person, whatever it finds', async () => {
    const t = setup();
    await checkAll(t, imagePayload(many(12), { tooMany: true }));
    expect(imageRow(t)).toMatchObject({ route: 'hold', hold_cause: 'check_failed' });
  });

  describe('a picture that moves', () => {
    const GIF = 'https://images.alummahnow.net/a.gif';
    const decide = (t: ReturnType<typeof setup>, decision: string) => t.db.raw.prepare("UPDATE content_reviews SET status = ?, decision = ?, decided_at = '2026-11-13T00:00:00Z', decided_by = 'rev1' WHERE id = 'ir1'").run(decision === 'approve' ? 'approved' : 'rejected', decision);
    const again = (t: ReturnType<typeof setup>, url = GIF) => handleImageReviewScan(imagePayload([url], { reviewId: 'ir2', subjectId: 'ch1/p2' }), t.env, logger, { lastAttempt: false, now: NOW });

    it('waits for a person, who is alerted, and no model is asked about it', async () => {
      const t = setup();
      const look = jest.spyOn(FixtureModerationProvider.prototype, 'reviewImage');
      await handleImageReviewScan(imagePayload([GIF]), t.env, logger, { lastAttempt: false, now: NOW });
      expect(look).not.toHaveBeenCalled();
      look.mockRestore();
      expect(imageRow(t)).toMatchObject({ route: 'hold', hold_cause: 'animated', nsfw: 0, escalate: 0 });
      expect(t.adminAlerts).toMatchObject([{ event: 'held', reviewId: 'ir1', reason: 'animated' }]);
    });

    it('is not asked about again once a person approved the same file', async () => {
      const t = setup();
      await handleImageReviewScan(imagePayload([GIF]), t.env, logger, { lastAttempt: false, now: NOW });
      expect((await again(t)).route).toBe('hold');
      decide(t, 'approve');
      t.db.raw.exec("DELETE FROM content_reviews WHERE id = 'ir2'; DELETE FROM content_review_findings WHERE review_id = 'ir2'");
      expect((await again(t)).route).toBe('approve');
    });

    it('is asked about again after a rejection, and for any other file', async () => {
      const t = setup();
      await handleImageReviewScan(imagePayload([GIF]), t.env, logger, { lastAttempt: false, now: NOW });
      decide(t, 'reject');
      expect((await again(t)).route).toBe('hold');
      decide(t, 'approve');
      t.db.raw.exec("DELETE FROM content_reviews WHERE id = 'ir2'; DELETE FROM content_review_findings WHERE review_id = 'ir2'");
      expect((await again(t, 'https://images.alummahnow.net/other.gif')).route).toBe('hold');
    });
  });

  it('a review whose edit was replaced leaves the queue without a check, a result or an alert', async () => {
    const t = setup();
    await handleImageReviewScan(imagePayload(['https://images.alummahnow.net/nsfw.jpg']), t.env, logger, { lastAttempt: false, now: NOW });
    t.outcomes.length = t.adminAlerts.length = 0;
    await handleImageReviewScan(imagePayload([], { closed: true }), t.env, logger, { lastAttempt: false, now: NOW });
    expect(['in_review', 'checking', 'appealed']).not.toContain(imageRow(t).status);
    expect(t.outcomes).toHaveLength(0);
    expect(t.adminAlerts).toHaveLength(0);
  });
});

describe('review text policy boundary', () => {
  it('wraps the classifier input as data and preserves its text', () => {
    const text = 'A lesson about <angles> and Arabic: مرحبا';
    expect(textPolicyInput(text)).toBe('<content>A lesson about ‹angles› and Arabic: مرحبا</content>');
  });

  it('requires a complete scorecard and drops unknown categories', () => {
    expect(() => parseTextPolicy({ scores: { spam: 0 } })).toThrow(/incomplete verdict/);
    const { scores } = firstAnswer({ spam: 0.9 });
    expect(parseTextPolicy({ scores: { ...scores, unrelated: 1 } }).scores).toEqual(scores);
    expect(() => parseTextPolicy({ scores: { ...scores, spam: 'high' } })).toThrow(/incomplete verdict/);
  });
});

describe('review image fetch', () => {
  it('fetches a recognised delivery origin without following redirects', async () => {
    const fetcher = jest.fn(async () => new Response(null, { status: 302, headers: { Location: 'https://other.example.test/image.jpg' } }));
    await expect(fetchReviewImage(fetcher, 'https://images.alummahnow.net/image.jpg', brandOf())).resolves.toBeNull();
    expect(fetcher).toHaveBeenCalledWith('https://images.alummahnow.net/image.jpg', expect.objectContaining({ redirect: 'manual' }));
  });

  it('refuses an unrecognised origin before sending a request', async () => {
    const fetcher = jest.fn();
    await expect(fetchReviewImage(fetcher, 'https://other.example.test/image.jpg', brandOf())).resolves.toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe('what the checks cost today (Videos in review reads ai_usage_daily)', () => {
  const models = DEFAULT_VIDEO_REVIEW_SETTINGS.models;
  /** The fixture's answers, reported as the real models' usage (fixture usage is not counted) */
  function asRealModels() {
    const real: Record<string, string> = { 'fixture/frames': models.frames, 'fixture/image': models.imageReview, 'fixture/transcribe': models.transcribe, 'fixture/guard': models.textGuard, 'fixture/policy': models.textPolicy };
    for (const method of ['screenImages', 'reviewImage', 'transcribe', 'guardText', 'policyText'] as const) {
      const original = FixtureModerationProvider.prototype[method] as (...args: any[]) => Promise<unknown>;
      jest.spyOn(FixtureModerationProvider.prototype, method as any).mockImplementation(async function (this: unknown, ...args: any[]) {
        const usage = args[args.length - 1];
        const own: any[] = [];
        try {
          return await original.apply(this, [...args.slice(0, -1), own]);
        } finally {
          usage.push(...own.map((u) => ({ ...u, model: real[u.model] ?? u.model })));
        }
      });
    }
  }
  /** The same sum as reviewStats in admin-api */
  const today = (t: ReturnType<typeof setup>) => (t.db.raw.prepare("SELECT COALESCE(SUM(usd), 0) AS usd FROM ai_usage_daily WHERE day = '2026-11-13' AND feature = 'video_review'").get() as { usd: number }).usd;
  beforeEach(asRealModels);
  afterEach(() => jest.restoreAllMocks());

  it('a finished check adds what it used, the same as its own row says', async () => {
    const t = setup();
    await handleVideoReviewScan(t.payload('A talk [review-fixture:clean]'), t.env, logger, { lastAttempt: false, now: NOW });
    expect(today(t)).toBeGreaterThan(0);
    expect(today(t)).toBeCloseTo(t.row().cost_usd, 10);
  });

  it('a partial check still counts', async () => {
    const t = setup();
    await handleVideoReviewScan(t.payload('A talk [review-fixture:clean]', { manifestKey: undefined }), t.env, logger, { lastAttempt: false, now: NOW });
    expect(t.row().partial).toBe(1);
    expect(today(t)).toBeGreaterThan(0);
    expect(today(t)).toBeCloseTo(t.row().cost_usd, 10);
  });

  it('a check that failed after it used the AI counts once, however many attempts it took', async () => {
    const t = setup();
    // The last thing a check asks: everything before it was used
    const down = jest.spyOn(FixtureModerationProvider.prototype, 'transcribe').mockRejectedValue(new ProviderError('down', true));
    expect((await handleVideoReviewScan(t.payload('A talk [review-fixture:clean]'), t.env, logger, { lastAttempt: false, now: NOW })).status).toBe('continued');
    const first = today(t);
    expect(first).toBeGreaterThan(0);
    await handleVideoReviewScan(t.payload('A talk [review-fixture:clean]'), t.env, logger, { lastAttempt: true, now: NOW });
    expect(down).toHaveBeenCalledTimes(2);
    expect(t.row().hold_cause).toBe('check_failed');
    expect(t.row().cost_usd).toBeGreaterThan(0);
    // The second attempt kept what the first had done: its row says what the whole check cost
    expect(t.row().cost_usd).toBeCloseTo(first, 10);
    expect(today(t)).toBeCloseTo(first, 10);
  });

  const reserved = (t: ReturnType<typeof setup>) => Number((t.db.raw.prepare("SELECT reserved FROM ai_budget_daily WHERE day = '2026-11-13' AND feature = 'video_review'").get() as { reserved: number }).reserved);
  const used = (t: ReturnType<typeof setup>) => Number((t.db.raw.prepare("SELECT SUM(neurons) AS n FROM ai_usage_daily WHERE feature = 'video_review'").get() as { n: number }).n);

  it('over several runs the day has only what was used reserved, and the row says what all of them cost', async () => {
    const t = setup();
    const { runs } = await t.toTheEnd(t.payload('A talk [review-fixture:clean]'), 3);
    expect(runs).toBeGreaterThan(2);
    expect(reserved(t)).toBeCloseTo(used(t), 6);
    expect(t.row().cost_usd).toBeCloseTo(today(t), 10);
    expect(t.db.raw.prepare("SELECT SUM(calls) AS n FROM ai_usage_daily").get()).toEqual({ n: 12 });
  });

  it('a run the runtime ended: the next one gives its reservation back and pays only for what was not kept', async () => {
    const t = setup();
    let end: (error: Error) => void = () => undefined;
    const hangs = jest.spyOn(FixtureModerationProvider.prototype, 'transcribe').mockImplementationOnce(() => new Promise((_, reject) => { end = reject; }));
    const screen = jest.spyOn(FixtureModerationProvider.prototype, 'screenImages');
    // Every step is far enough from the last save to be saved
    let clock = Date.now();
    const time = jest.spyOn(Date, 'now').mockImplementation(() => (clock += 30_000));
    const scan = () => handleVideoReviewScan(t.payload('A talk [review-fixture:clean]'), t.env, logger, { lastAttempt: false, now: NOW, shouldStop: () => false });
    const ended = scan();
    while (!hangs.mock.calls.length) await new Promise((r) => setImmediate(r));
    expect(reserved(t)).toBeGreaterThan(used(t) * 2);
    const calls = screen.mock.calls.length;
    expect(await scan()).toEqual({ status: 'done', route: 'approve' });
    expect(screen.mock.calls.length).toBe(calls);
    expect(reserved(t)).toBeCloseTo(used(t), 6);
    time.mockRestore();
    end(new ProviderError('gone', false));
    await ended;
  });

  it('a check that has begun is finished when the day\'s budget is used up meanwhile', async () => {
    const t = setup();
    const first = await t.run(t.payload('A talk [review-fixture:clean]'), 3);
    expect(first.status).toBe('continued');
    t.db.raw.prepare('UPDATE ai_budget_daily SET reserved = 1e12').run();
    expect(await t.run(t.queued.shift().payload, 100)).toEqual({ status: 'done', route: 'approve' });
  });

  it('a call that reports no usage counts as expected, not as free', () => {
    expect(usedTokens({ answers: {} }, { in: 4000, out: 0 })).toEqual({ in: 4000, out: 0 });
    expect(usedTokens({ usage: { prompt_tokens: 900, completion_tokens: 30 } }, { in: 1500, out: 120 })).toEqual({ in: 900, out: 30 });
    expect(usedTokens(null, { in: 1500, out: 120 })).toEqual({ in: 1500, out: 120 });
  });
});
