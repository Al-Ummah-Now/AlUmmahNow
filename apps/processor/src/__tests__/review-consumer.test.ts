/**
 * Pre-publication review consumer (docs/specs/VIDEO-REVIEW.md §4) against the real reports D1
 * schema (admin-api migrations, node:sqlite) with the FIXTURE provider. Nothing here calls a model:
 * the Workers AI provider refuses to be built under test (asserted below).
 */
import { createLogger } from '@al-ummah/logger';
import { DEFAULT_VIDEO_REVIEW_SETTINGS, MessageType, normaliseVideoReviewSettings, type VideoReviewScanPayload } from '@al-ummah/shared-types';
import { brandOf } from '@al-ummah/tenancy';
import { handleImageReviewScan, handleVideoReviewAppeal, handleVideoReviewScan, type ReviewConsumerEnv } from '../review/consumer';
import { fetchReviewImage } from '../review/pipeline';
import { FixtureModerationProvider, ProviderError, parseTextPolicyVerdict, reviewPolicyInput, usedTokens, WorkersAiModerationProvider, assertRealAiAllowed } from '../review/provider';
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
  };
}

function setup(opts: { budgetUsd?: number; frames?: number; videosStatus?: number } = {}) {
  const db = createSqliteD1(REPORTS_MIGRATIONS_DIR);
  const outcomes: Array<{ url: string; body: any }> = [];
  const sent: any[] = [];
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
  return { db, env, outcomes, sent, adminAlerts, payload, row, findings };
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
});

describe('review text policy boundary', () => {
  it('wraps the classifier input as data and preserves its text', () => {
    const text = 'A lesson about <angles> and Arabic: مرحبا';
    expect(reviewPolicyInput(text)).toBe('<content>A lesson about ‹angles› and Arabic: مرحبا</content>');
  });

  it('requires a complete scorecard and drops unknown categories', () => {
    expect(() => parseTextPolicyVerdict({ scores: { spam: 0 } })).toThrow(/incomplete verdict/);
    const scores = {
      sexual_explicit_language: 0, hate: 0, sectarian_hate: 0, violent_extremism: 0,
      harassment: 0, charity_scam: 0, spam: 0.9, impersonation: 0, misinfo_health: 0, self_harm: 0,
    };
    expect(parseTextPolicyVerdict({ scores: { ...scores, unrelated: 1 } }).scores).toEqual(scores);
    expect(() => parseTextPolicyVerdict({ scores: { ...scores, spam: 'high' } })).toThrow(/incomplete verdict/);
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

  it('a check that failed after it used the AI counts, on every attempt', async () => {
    const t = setup();
    // The last thing a check asks: everything before it was used
    const down = jest.spyOn(FixtureModerationProvider.prototype, 'transcribe').mockRejectedValue(new ProviderError('down', true));
    expect((await handleVideoReviewScan(t.payload('A talk [review-fixture:clean]'), t.env, logger, { lastAttempt: false, now: NOW })).status).toBe('retry');
    const first = today(t);
    expect(first).toBeGreaterThan(0);
    await handleVideoReviewScan(t.payload('A talk [review-fixture:clean]'), t.env, logger, { lastAttempt: true, now: NOW });
    expect(down).toHaveBeenCalledTimes(2);
    expect(t.row().hold_cause).toBe('check_failed');
    expect(t.row().cost_usd).toBeGreaterThan(0);
    expect(today(t)).toBeCloseTo(first + t.row().cost_usd, 10);
  });

  it('a call that reports no usage counts as expected, not as free', () => {
    expect(usedTokens({ answers: {} }, { in: 4000, out: 0 })).toEqual({ in: 4000, out: 0 });
    expect(usedTokens({ usage: { prompt_tokens: 900, completion_tokens: 30 } }, { in: 1500, out: 120 })).toEqual({ in: 900, out: 30 });
    expect(usedTokens(null, { in: 1500, out: 120 })).toEqual({ in: 1500, out: 120 });
  });
});
