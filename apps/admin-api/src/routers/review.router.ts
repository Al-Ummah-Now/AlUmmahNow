/**
 * /api/review/* — the video review queue for people, web (admin-web) and native (the native admin
 * app) alike: JSON, cursor paging, the same auth (docs/specs/VIDEO-REVIEW.md §6).
 *
 *   GET  /queue?tab=action_needed|checking|passed|history|shadow&sort=&cursor=&escalated=1&sample=1&q=   the queue; a cursor
 *                                                   belongs to its tab and sort, with another one the list starts again.
 *                                                   q: words of the title or channel, over the newest 500 of the tab
 *                                                   (`searchLimited`: it holds more)
 *   GET  /stats                                     queue size, live queue time, what the check did today and what the
 *                                                   checks cost, whether the checks are on, shadow report
 *   GET  /video/:videoId                             what the checks of its text and of its picture and sound said (moderators, admins)
 *   GET  /alerts            POST /alerts {on}        my instant alerts (in-app + push, VR6)
 *   GET  /alerts/app        PUT  /alerts/app {kind, enabled}  my Admin app alerts of the review queue: an item waits, one I
 *                                                   followed is decided (the same switches as `push` of /api/notifications,
 *                                                   which review-only roles cannot open)
 *   GET  /settings          PUT  /settings          review settings (admins; audited)
 *   GET  /accuracy                                  how often the check is right by people's answers, limits they suggest, and
 *                                                   whether it is ready to hold videos (admins)
 *   PUT  /limits {category, limit, from}            accepts the suggested limit, or goes back to a lower one or none (null) (admins; audited)
 *   GET  /check-again?hours=2                        checks that stopped (still checking after `hours`) or failed; changes nothing (admins)
 *   POST /check-again {ids, hours?}                  runs those checks again, up to 25, with an answer for each (admins; audited)
 *   PUT  /channels/:channelId/trust {trusted}        post-hoc review for a channel (admins; audited)
 *   PUT  /answers {reviews: [ids], answer: right|wrong|null, findings?: [ids]}  one answer for all open findings of up to a page
 *                                                   of reviews; null takes back those of `findings` that were given so
 *   GET  /:id                                        one review: findings with their answers, history, subject
 *   PUT  /:id/answers {findings: [ids] | 'all', answer: right|wrong|null, reason?}  whether findings are right ('all': those
 *                                                   without an answer; null takes them back); in every state, changes no decision
 *   POST /:id/missed {category, atMs?, note?}        something the check did not find
 *   PUT  /:id/missed/:missedId   DELETE /:id/missed/:missedId
 *   PUT  /:id/clean {clean}                          a video that passed: a person found nothing in it either
 *   GET  /:id/media?key=review/...                   a frame or manifest of the review (streamed)
 *   POST /audit/capture {event, installId, reviewId?} a screenshot or screen recording in a native app (audited; lib/review/capture.ts)
 *   POST /:id/reveal {target}                        audited reveal of a blurred NSFW item
 *   POST /:id/claim                                  hold it for 3 minutes, or renew my hold
 *   POST /:id/decision {decision, reasonCode?, note?, version?} approve | reject | escalate | undo
 *
 * 409 `claimed` {assignedToName, claimExpiresAt}: someone else has it. 409 `already_decided` {status, decision,
 * decidedByName, decidedAt, version}: it was decided, or changed since `version` (each row carries its own).
 *
 * Step-up (middleware/step-up-routes.ts): revealing an item with a minor flagged and approving an
 * escalated item need a fresh sign-in (revealNeedsStepUp, approveNeedsStepUp below).
 *
 * Who: content reviewers, senior reviewers, moderators and admins (isReviewer). Escalations and
 * appeals of escalated items are senior only (VR7). Settings and trust: admins.
 */
import { Hono, type Context } from 'hono';
import { aiModerationState, aboutChildren, isAdmin, isModerator, isReviewer, readVideoReviewSettings, writeVideoReviewSettings, effectiveReviewMode, REVIEW_LIMIT_SUGGESTED_MAX, REVIEW_PUSH_KINDS, REVIEW_QUEUE_SORTS, REVIEW_QUEUE_TABS, type ReviewQueueSort, type ReviewSettingsBucket } from '@al-ummah/shared-types';
import { alertsOn, checksToday, claimReview, decideReview, PAGE_MAX, getReview, listQueue, recordReveal, reviewAudio, reviewMedia, reviewRisk, reviewStats, ReviewError, setAlerts, type QueueQuery, type Reviewer, type ReviewEnv } from '../lib/review/queue';
import { FINDINGS_MAX, REASON_MAX, answerFindings, answerReviews, markClean, removeMissed, saveMissed } from '../lib/review/answers';
import { personName } from '../lib/review/names';
import { pushAlertSwitches, setPushAlert } from '../lib/admin-push-alerts';
import { sendReviewEvent } from '../lib/review/alert-events';
import { RUN_MAX, STOPPED_AFTER_HOURS, STOPPED_HOURS, checkAgain, checkAgainList } from '../lib/review/check-again';
import { parseCapture, recordCapture } from '../lib/review/capture';
import { readAccuracy } from '../lib/review/accuracy';
import { videoChecks } from '../lib/review/video-checks';
import { readConfig, type D1Like } from '../lib/aiModeration';
import { OWN_ITEM, OWN_ITEM_MESSAGE, ownItem } from '../lib/moderation/own-item';
import { apiError } from '../lib/api-error';
import { logger } from '../lib/logger';
import type { AdminBindings, AuthContext } from '../base/types';

type Env = { Bindings: ReviewEnv & { channels?: R2Bucket; VIDEO_REVIEW_ALLOWED?: string }; Variables: { auth?: AuthContext } };
type C = Context<Env>;

const app = new Hono<Env>();

function reviewerOf(c: C): Reviewer {
  const auth = c.get('auth');
  if (!auth?.userId || !isReviewer(auth.roles ?? [])) throw new ReviewError(403, 'reviewer_only', 'A reviewer role is required');
  return { id: auth.userId, roles: auth.roles ?? [] };
}

function adminOf(c: C): Reviewer {
  const reviewer = reviewerOf(c);
  if (!isAdmin(reviewer.roles)) throw new ReviewError(403, 'admin_only', 'Only admins do this');
  return reviewer;
}

app.onError((error, c) => {
  if (error instanceof ReviewError && error.extra) return apiError(c, error.status, error.code, error.extra);
  if (error instanceof ReviewError) return c.json({ success: false, code: error.code, error: error.message }, error.status, error.status === 429 ? { 'Retry-After': '600' } : {});
  logger.error('[Review] Request failed', { path: c.req.path, error: error instanceof Error ? error.message : String(error) });
  return c.json({ success: false, code: 'internal_error', error: 'Internal error' }, 500);
});

/** After the answer: the Admin app alerts of this review (lib/review/alert-events.ts). */
function tellAlerts(c: C, event: 'opened' | 'claimed' | 'decided', reviewId: string, reviewer: Reviewer): void {
  const work = sendReviewEvent(c.env, event, reviewId, reviewer.id);
  try {
    c.executionCtx.waitUntil(work);
  } catch {
    void work;
  }
}

/** Whether videos are checked here (the stored mode does nothing where VIDEO_REVIEW_ALLOWED is not set). */
async function modeHere(c: C) {
  const settings = await readVideoReviewSettings(c.env.global_settings as ReviewSettingsBucket | undefined, true);
  return { mode: effectiveReviewMode(settings, c.env.VIDEO_REVIEW_ALLOWED), allowedHere: c.env.VIDEO_REVIEW_ALLOWED === 'true' };
}

/** Whether AI moderation checks text (titles and descriptions too). */
const textConfig = (c: C) => readConfig(c.env.REPORTS_DB as unknown as D1Like);

app.get('/queue', async (c) => {
  const reviewer = reviewerOf(c);
  const tab = (c.req.query('tab') ?? 'action_needed') as QueueQuery['tab'];
  if (!(REVIEW_QUEUE_TABS as readonly string[]).includes(tab)) throw new ReviewError(400, 'invalid_request', `tab must be one of ${REVIEW_QUEUE_TABS.join(', ')}`);
  const sort = c.req.query('sort') as ReviewQueueSort | undefined;
  if (sort && !(REVIEW_QUEUE_SORTS as readonly string[]).includes(sort)) throw new ReviewError(400, 'invalid_request', `sort must be one of ${REVIEW_QUEUE_SORTS.join(', ')}`);
  const result = await listQueue(c.env, reviewer, { tab, sort, cursor: c.req.query('cursor'), limit: Number(c.req.query('limit')) || undefined, escalatedOnly: c.req.query('escalated') === '1', sampleOnly: tab === 'passed' && c.req.query('sample') === '1', search: c.req.query('q') });
  return c.json({ success: true, result });
});

app.get('/stats', async (c) => {
  const reviewer = reviewerOf(c);
  const now = new Date();
  const [stats, today, mode, text] = await Promise.all([reviewStats(c.env.REPORTS_DB, reviewer, now), checksToday(c.env.REPORTS_DB, reviewer, now), modeHere(c), textConfig(c)]);
  return c.json({ success: true, result: { ...stats, today, ...mode, textChecks: aiModerationState(text) } });
});

app.get('/video/:videoId', async (c) => {
  const reviewer = reviewerOf(c);
  // For the video's own admin page: review-only roles open neither it nor AI moderation
  if (!isModerator(reviewer.roles)) throw new ReviewError(403, 'admin_only', 'An admin role is required');
  const [{ mode }, text] = await Promise.all([modeHere(c), textConfig(c)]);
  return c.json({ success: true, result: await videoChecks(c.env, reviewer, c.req.param('videoId'), { mode, text }) });
});

app.get('/alerts', async (c) => {
  const reviewer = reviewerOf(c);
  return c.json({ success: true, result: { alerts: await alertsOn(c.env.REPORTS_DB, reviewer) } });
});

app.post('/alerts', async (c) => {
  const reviewer = reviewerOf(c);
  const body = (await c.req.json().catch(() => ({}))) as { on?: unknown };
  return c.json({ success: true, result: await setAlerts(c.env.REPORTS_DB, reviewer, body.on !== false) });
});

app.get('/alerts/app', async (c) => {
  const reviewer = reviewerOf(c);
  const { review_waiting, review_decided } = await pushAlertSwitches(c.env as unknown as AdminBindings, reviewer.id, reviewer.roles);
  return c.json({ success: true, result: { push: { review_waiting, review_decided } } });
});

app.put('/alerts/app', async (c) => {
  const reviewer = reviewerOf(c);
  const body = (await c.req.json().catch(() => null)) as { kind?: unknown; enabled?: unknown } | null;
  const kind = REVIEW_PUSH_KINDS.find((k) => k === body?.kind);
  if (!kind || typeof body?.enabled !== 'boolean') throw new ReviewError(400, 'invalid_request', `kind must be one of ${REVIEW_PUSH_KINDS.join(', ')}, enabled true or false`);
  await setPushAlert(c.env as unknown as AdminBindings, reviewer.id, kind, body.enabled);
  return c.json({ success: true, result: { ok: true } });
});

app.get('/settings', async (c) => {
  reviewerOf(c);
  const settings = await readVideoReviewSettings(c.env.global_settings as ReviewSettingsBucket | undefined, true);
  // QA and stage: the stored mode is shown, but nothing runs there (VIDEO_REVIEW_ALLOWED)
  return c.json({ success: true, result: { settings, effectiveMode: effectiveReviewMode(settings, c.env.VIDEO_REVIEW_ALLOWED), allowedHere: c.env.VIDEO_REVIEW_ALLOWED === 'true' } });
});

const holds = (mode: unknown) => mode === 'enforce' || mode === 'enforce_nsfw';

app.put('/settings', async (c) => {
  const admin = adminOf(c);
  if (!c.env.global_settings) throw new ReviewError(502, 'not_configured', 'global_settings is not bound');
  const patch = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!patch || typeof patch !== 'object') throw new ReviewError(400, 'invalid_request', 'A JSON object is required');
  // A limit of one category is changed by PUT /limits only, which looks at what it would lose
  delete patch.categoryLimits;
  const { confirmNotReady } = patch;
  delete patch.confirmNotReady;
  const before = await readVideoReviewSettings(c.env.global_settings as ReviewSettingsBucket, true);
  if (holds(patch.mode) && !holds(before.mode) && confirmNotReady !== true) {
    const { readiness } = await readAccuracy(c.env.REPORTS_DB, before);
    if (!readiness.ready) throw new ReviewError(409, 'not_ready', 'The answers do not show yet that the check is right often enough', { readiness });
  }
  const settings = await writeVideoReviewSettings(c.env.global_settings as ReviewSettingsBucket, patch as never, admin.id);
  await c.env.REPORTS_DB.prepare(`INSERT INTO moderation_actions (id, signal_id, subject_type, subject_id, action, actor_type, actor_id, reason, details_json, created_at) VALUES (?, NULL, 'video_review', 'settings', 'config_change', 'user', ?, NULL, ?, ?)`)
    .bind(crypto.randomUUID(), admin.id, JSON.stringify({ before: { mode: before.mode, thresholds: before.thresholds }, patch, ...(confirmNotReady === true ? { confirmNotReady } : {}) }), new Date().toISOString())
    .run();
  logger.info('[Review] Settings changed', { actorId: admin.id, mode: settings.mode });
  return c.json({ success: true, result: { settings, effectiveMode: effectiveReviewMode(settings, c.env.VIDEO_REVIEW_ALLOWED) } });
});

app.get('/accuracy', async (c) => {
  adminOf(c);
  const settings = await readVideoReviewSettings(c.env.global_settings as ReviewSettingsBucket | undefined, true);
  return c.json({ success: true, result: await readAccuracy(c.env.REPORTS_DB, settings) });
});

app.put('/limits', async (c) => {
  const admin = adminOf(c);
  if (!c.env.global_settings) throw new ReviewError(502, 'not_configured', 'global_settings is not bound');
  const body = (await c.req.json().catch(() => null)) as { category?: unknown; limit?: unknown; from?: unknown } | null;
  const { category, limit, from } = body ?? {};
  const isLimit = (value: unknown): value is number | null => value === null || (typeof value === 'number' && value > 0 && value <= 1);
  if (typeof category !== 'string' || !/^[A-Za-z0-9_]{1,40}$/.test(category) || !isLimit(limit) || !isLimit(from)) throw new ReviewError(400, 'invalid_request', 'category, limit and from (0 to 1, or null) are required');
  const bucket = c.env.global_settings as ReviewSettingsBucket;
  const before = await readVideoReviewSettings(bucket, true);
  const now = before.categoryLimits?.[category] ?? null;
  if (now !== from) throw new ReviewError(409, 'changed', 'The limit was changed in between', { limit: now });
  // Lower or none makes the check stricter: always allowed. Higher only as far as the answers and the test set go
  if (limit !== null && limit > (now ?? 0)) {
    const found = aboutChildren(category) ? undefined : (await readAccuracy(c.env.REPORTS_DB, before)).categories.find((x) => x.category === category);
    if (!found?.suggestion || limit > Math.min(found.suggestion.suggested, REVIEW_LIMIT_SUGGESTED_MAX)) throw new ReviewError(409, 'not_suggested', 'The answers do not allow this limit', { advice: found?.advice ?? 'few' });
  }
  const categoryLimits = { ...before.categoryLimits };
  if (limit === null) delete categoryLimits[category];
  else categoryLimits[category] = limit;
  await writeVideoReviewSettings(bucket, { categoryLimits }, admin.id);
  await c.env.REPORTS_DB.prepare(`INSERT INTO moderation_actions (id, signal_id, subject_type, subject_id, action, actor_type, actor_id, reason, details_json, created_at) VALUES (?, NULL, 'video_review', 'settings', 'config_change', 'user', ?, NULL, ?, ?)`)
    .bind(crypto.randomUUID(), admin.id, JSON.stringify({ limit: { category, from: now, to: limit } }), new Date().toISOString())
    .run();
  logger.info('[Review] Limit of a category changed', { actorId: admin.id, category, from: now, to: limit });
  return c.json({ success: true, result: { category, limit, previous: now } });
});

function stoppedHours(value: unknown): number {
  const hours = value === undefined ? STOPPED_AFTER_HOURS : Number(value);
  if (!Number.isInteger(hours) || hours < STOPPED_HOURS.min || hours > STOPPED_HOURS.max) throw new ReviewError(400, 'invalid_request', `hours must be a whole number from ${STOPPED_HOURS.min} to ${STOPPED_HOURS.max}`);
  return hours;
}

app.get('/check-again', async (c) => {
  const admin = adminOf(c);
  const hours = stoppedHours(c.req.query('hours'));
  return c.json({ success: true, result: { hours, runMax: RUN_MAX, ...(await checkAgainList(c.env, admin, hours)) } });
});

app.post('/check-again', async (c) => {
  const admin = adminOf(c);
  const body = (await c.req.json().catch(() => null)) as { ids?: unknown; hours?: unknown } | null;
  const ids = Array.isArray(body?.ids) ? [...new Set(body.ids)] : [];
  if (!ids.length || ids.length > RUN_MAX || !ids.every((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 100)) throw new ReviewError(400, 'invalid_request', `ids must be 1 to ${RUN_MAX} review ids`);
  return c.json({ success: true, result: await checkAgain(c.env, admin, ids as string[], stoppedHours(body?.hours)) });
});

app.put('/channels/:channelId/trust', async (c) => {
  const admin = adminOf(c);
  const channelId = c.req.param('channelId');
  const body = (await c.req.json().catch(() => ({}))) as { trusted?: unknown };
  if (typeof body.trusted !== 'boolean') throw new ReviewError(400, 'invalid_request', 'trusted must be true or false');
  const bucket = c.env.channels;
  if (!bucket) throw new ReviewError(502, 'not_configured', 'channels is not bound');
  for (let attempt = 0; attempt < 5; attempt++) {
    const object = await bucket.get(channelId);
    if (!object) throw new ReviewError(404, 'not_found', 'Channel not found');
    const channel = (await object.json()) as Record<string, unknown>;
    const mine = ownItem(admin, channel.userId);
    if (mine.refused) throw new ReviewError(403, OWN_ITEM, OWN_ITEM_MESSAGE);
    if (body.trusted) channel.reviewTrusted = true;
    else delete channel.reviewTrusted;
    if (await bucket.put(channelId, JSON.stringify(channel), { httpMetadata: { contentType: 'application/json' }, onlyIf: { etagMatches: object.etag } })) {
      await c.env.REPORTS_DB.prepare(`INSERT INTO moderation_actions (id, signal_id, subject_type, subject_id, action, actor_type, actor_id, reason, details_json, created_at) VALUES (?, NULL, 'channel', ?, ?, 'user', ?, NULL, ?, ?)`)
        .bind(crypto.randomUUID(), channelId, body.trusted ? 'review_trust' : 'review_untrust', admin.id, mine.details.ownItem ? JSON.stringify(mine.details) : null, new Date().toISOString())
        .run();
      return c.json({ success: true, result: { channelId, trusted: body.trusted } });
    }
  }
  throw new ReviewError(409, 'busy', 'The channel kept changing; try again');
});

app.post('/audit/capture', async (c) => {
  const reviewer = reviewerOf(c);
  const input = parseCapture(await c.req.json().catch(() => null));
  return c.json({ success: true, result: await recordCapture(c.env.REPORTS_DB, reviewer, input) });
});

app.put('/answers', async (c) => {
  const reviewer = reviewerOf(c);
  const body = (await c.req.json().catch(() => null)) as { reviews?: unknown; answer?: unknown; findings?: unknown } | null;
  const idsOf = (value: unknown, max: number, name: string): string[] => {
    const ids = Array.isArray(value) ? [...new Set(value)] : [];
    if (!ids.length || ids.length > max || !ids.every(isId)) throw new ReviewError(400, 'invalid_request', `${name} must be 1 to ${max} ids`);
    return ids as string[];
  };
  const reviews = idsOf(body?.reviews, PAGE_MAX, 'reviews');
  const findings = body?.findings === undefined ? undefined : idsOf(body.findings, PAGE_MAX * FINDINGS_MAX, 'findings');
  return c.json({ success: true, result: await answerReviews(c.env, reviewer, { reviews, answer: answerOf(body?.answer), findings }) });
});

app.get('/:id', async (c) => {
  const reviewer = reviewerOf(c);
  const id = c.req.param('id');
  const result = await getReview(c.env, reviewer, id);
  if (!result.review.decided_at) tellAlerts(c, 'opened', id, reviewer);
  return c.json({ success: true, result });
});

app.get('/:id/media', async (c) => {
  const reviewer = reviewerOf(c);
  const object = await reviewMedia(c.env, reviewer, c.req.param('id'), c.req.query('key') ?? '');
  return new Response(object.body, {
    headers: {
      'content-type': object.httpMetadata?.contentType ?? 'application/octet-stream',
      // Unpublished, possibly NSFW media: never cached anywhere
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
    },
  });
});

// An audio track under review (AUN-MULTI-AUDIO MA8): the reviewer's <audio> player
app.get('/:id/audio', async (c) => {
  const reviewer = reviewerOf(c);
  return reviewAudio(c.env, reviewer, c.req.param('id'), c.req.header('range') ?? null);
});

app.post('/:id/reveal', async (c) => {
  const reviewer = reviewerOf(c);
  const body = (await c.req.json().catch(() => ({}))) as { target?: unknown };
  return c.json({ success: true, result: await recordReveal(c.env.REPORTS_DB, reviewer, c.req.param('id'), String(body.target ?? 'item')) });
});

const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 100;
function answerOf(value: unknown): 'right' | 'wrong' | null {
  if (value === null) return null;
  if (value === 'right') return 'right';
  if (value === 'wrong') return 'wrong';
  throw new ReviewError(400, 'invalid_request', 'answer must be right, wrong or null');
}
/** An optional text; anything else than a text is refused, a long one too. */
function optionalText(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > REASON_MAX) throw new ReviewError(400, 'invalid_request', `${field} must be a text of at most ${REASON_MAX} characters`);
  return value;
}

app.put('/:id/answers', async (c) => {
  const reviewer = reviewerOf(c);
  const body = (await c.req.json().catch(() => null)) as { findings?: unknown; answer?: unknown; reason?: unknown } | null;
  const findings = body?.findings === 'all' ? 'all' : Array.isArray(body?.findings) ? [...new Set(body.findings)] : [];
  if (findings !== 'all' && (!findings.length || findings.length > FINDINGS_MAX || !findings.every(isId))) throw new ReviewError(400, 'invalid_request', `findings must be 'all' or 1 to ${FINDINGS_MAX} ids`);
  return c.json({ success: true, result: await answerFindings(c.env, reviewer, c.req.param('id'), { findings: findings as string[] | 'all', answer: answerOf(body?.answer), reason: optionalText(body?.reason, 'reason') }) });
});

async function missedOf(c: C) {
  const body = (await c.req.json().catch(() => null)) as { category?: unknown; atMs?: unknown; note?: unknown } | null;
  const atMs = body?.atMs ?? null;
  if (atMs !== null && !(Number.isInteger(atMs) && (atMs as number) >= 0 && (atMs as number) <= 86_400_000 * 2)) throw new ReviewError(400, 'invalid_request', 'atMs must be a time in the video, in milliseconds');
  return { category: String(body?.category ?? ''), atMs: atMs as number | null, note: optionalText(body?.note, 'note') };
}

app.post('/:id/missed', async (c) => {
  const reviewer = reviewerOf(c);
  return c.json({ success: true, result: await saveMissed(c.env, reviewer, c.req.param('id'), await missedOf(c), null, await personName(c.env, reviewer.id)) });
});

app.put('/:id/missed/:missedId', async (c) => {
  const reviewer = reviewerOf(c);
  return c.json({ success: true, result: await saveMissed(c.env, reviewer, c.req.param('id'), await missedOf(c), c.req.param('missedId'), await personName(c.env, reviewer.id)) });
});

app.delete('/:id/missed/:missedId', async (c) => {
  const reviewer = reviewerOf(c);
  return c.json({ success: true, result: await removeMissed(c.env, reviewer, c.req.param('id'), c.req.param('missedId')) });
});

app.put('/:id/clean', async (c) => {
  const reviewer = reviewerOf(c);
  const body = (await c.req.json().catch(() => null)) as { clean?: unknown } | null;
  if (typeof body?.clean !== 'boolean') throw new ReviewError(400, 'invalid_request', 'clean must be true or false');
  return c.json({ success: true, result: await markClean(c.env, reviewer, c.req.param('id'), body.clean) });
});

app.post('/:id/claim', async (c) => {
  const reviewer = reviewerOf(c);
  const id = c.req.param('id');
  const { renewed, ...claim } = await claimReview(c.env, reviewer, id);
  if (!renewed) tellAlerts(c, 'claimed', id, reviewer);
  return c.json({ success: true, result: claim });
});

app.post('/:id/decision', async (c) => {
  const reviewer = reviewerOf(c);
  const body = (await c.req.json().catch(() => null)) as { decision?: unknown; reasonCode?: unknown; note?: unknown; locale?: unknown; version?: unknown } | null;
  const decision = body?.decision;
  if (decision !== 'approve' && decision !== 'reject' && decision !== 'escalate' && decision !== 'undo') throw new ReviewError(400, 'invalid_request', 'decision must be approve, reject, escalate or undo');
  const version = body?.version ?? undefined;
  if (version !== undefined && !(Number.isInteger(version) && (version as number) > 0)) throw new ReviewError(400, 'invalid_request', 'version must be the version of the review');
  const id = c.req.param('id');
  const result = await decideReview(c.env, reviewer, id, { decision, reasonCode: typeof body?.reasonCode === 'string' ? body.reasonCode : undefined, note: typeof body?.note === 'string' ? body.note : undefined, locale: body?.locale === 'ar' ? 'ar' : body?.locale === 'en' ? 'en' : undefined, version: version as number | undefined }).catch((error: unknown) => {
    // Closed without a decision: the alerts about it go away too
    if (error instanceof ReviewError && error.code === 'edited_since') tellAlerts(c, 'decided', id, reviewer);
    throw error;
  });
  if (decision !== 'undo') tellAlerts(c, 'decided', id, reviewer);
  logger.info('[Review] Decision', { reviewId: id, decision, reviewerId: reviewer.id });
  return c.json({ success: true, result });
});

/**
 * The review's risk for a step-up `when`: null when the caller is no reviewer or may not open the
 * review (the handler answers 403/404 as usual). No REPORTS_DB, or a failed read: ask for the
 * step-up (fail closed), like the workflows' requestNeedsStepUp.
 */
async function riskFor(c: Context): Promise<{ minor: boolean; escalated: boolean } | null | 'unknown'> {
  const id = c.req.param('id');
  const roles = (c.get('auth') as AuthContext | undefined)?.roles ?? [];
  if (!id || !isReviewer(roles)) return null;
  const db = (c.env as ReviewEnv | undefined)?.REPORTS_DB;
  if (!db) return 'unknown';
  try {
    return await reviewRisk(db, roles, id);
  } catch (error) {
    logger.warn('[Review] Step-up check could not read the review', { reviewId: id, error: error instanceof Error ? error.message : String(error) });
    return 'unknown';
  }
}

/** Step-up `when` for POST /:id/reveal: the review has a minor flagged (AUN-VIDEO-REVIEW, AUTH-PASSKEYS). */
export async function revealNeedsStepUp(c: Context): Promise<boolean> {
  const risk = await riskFor(c);
  return risk === 'unknown' || !!risk?.minor;
}

/**
 * Step-up `when` for POST /:id/decision: approving an escalated review. Reject, escalate and undo,
 * and a body that is not JSON (the handler answers 400), never step up. The body is read from a
 * clone: the handler reads it again.
 */
export async function approveNeedsStepUp(c: Context): Promise<boolean> {
  let decision: unknown;
  try {
    decision = ((await c.req.raw.clone().json()) as { decision?: unknown } | null)?.decision;
  } catch {
    return false;
  }
  if (decision !== 'approve') return false;
  const risk = await riskFor(c);
  return risk === 'unknown' || !!risk?.escalated;
}

export default app;
