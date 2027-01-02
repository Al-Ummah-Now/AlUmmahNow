/**
 * /api/review/kids: videos for kids and whether they suit young children (shared-types kids-check.ts).
 *
 *   GET  /?view=decide|waiting|suitable|not_suitable|needs_person|failed|all&category=&limit=&offset=   the list, with the counts of every view
 *   GET  /settings          PUT /settings {enabled?, dailyNeuronCap?}    the check itself (admins change it; audited)
 *   GET  /:id                                       one video: reasons, evidence, the current attempt's log, who did what
 *   POST /:id/decision {suitable, contentKey}       a person's answer; it stands until the content changes
 *   POST /:id/move {category}                       to a category that is not for kids
 *   POST /:id/unmark                                takes the made-for-kids mark off
 *   POST /:id/recheck                               runs the check again
 *
 * Who: whoever may decide video reviews (review:decide). A creator has no way in here: these routes take staff roles
 * only. A video held for possible child abuse (`held`) is only for the people who handle escalated reviews
 * (review:escalated); the hold outlives edits and new checks. Its picture is never sent here: its report is in the
 * existing child-safety queue, and it is looked at there. Calling it suitable needs a fresh sign-in
 * (middleware/step-up-routes.ts), as approving an escalated review does.
 *
 * Whoever uploaded the video decides nothing about it (403 `own_item`); a super admin may, and the record says so.
 *
 * A video under a takedown (lib/moderation/takedown.ts) is only for super admins: not listed, and 403 by its id.
 *
 * 409 `changed_since`: the video was edited after the page was loaded, so the decision was about something else.
 * 409 `age_restricted`: an age-restricted video is never suitable for kids; the restriction comes off first.
 */
import { Hono, type Context } from 'hono';
import { CATEGORY_SLUG_PATTERN, categoryAssignability, getKidsCheck, getVideoCategories, captionJobNeedsActionKey, kidsCheckNeedsActionKey, loadVideoCategories, resolveNeedsAction, type SearchDb } from '@al-ummah/shared-types';
import type { AdminBindings, AuthContext } from '../base/types';
import { apiError } from '../lib/api-error';
import type { D1Like, Producer } from '../lib/categorySuggestions';
import { signThumbnails, type StoredPicture } from '../lib/content/signThumbnails';
import { callVideos, type VideosClientEnv } from '../lib/content/videosClient';
import {
  KIDS_CHECK_VIEWS,
  decideKids,
  kidsCheckCounts,
  listKidsChecks,
  moveOutOfKids,
  readKidsCheck,
  readKidsCheckConfig,
  readKidsCheckUsage,
  recheckKids,
  removeKidsMark,
  videoOwner,
  writeKidsCheckConfig,
  type KidsActionResult,
  type KidsCheckDetail,
  type KidsCheckEnv,
  type KidsCheckListView,
} from '../lib/kidsChecks';
import { logger } from '../lib/logger';
import { OWN_ITEM, ownItem } from '../lib/moderation/own-item';
import { hiddenFrom, hiddenVideoIds } from '../lib/moderation/takedown';
import { resolveNames } from '../lib/queue/names';
import { hasPermission } from '../lib/roles';
import { pageLimit } from '../middleware/page-limit';

/** `kidsHoldSignIn`: the step-up check ran because this video is held, so "suitable" may lift the hold */
type Env = { Bindings: AdminBindings; Variables: { auth?: AuthContext; kidsHoldSignIn?: boolean } };
type C = Context<Env>;

const app = new Hono<Env>();
const actorOf = (c: C) => c.get('auth')?.userId ?? 'unknown';
const may = (c: C, permission: Parameters<typeof hasPermission>[1]) => hasPermission(c.get('auth')?.roles, permission);

app.use('*', async (c, next) => {
  if (!may(c, 'review:decide')) return apiError(c, 403, 'forbidden');
  if (!c.env.SEARCH_DB) return apiError(c, 503, 'service_unavailable');
  await loadVideoCategories(c.env.SEARCH_DB as unknown as SearchDb);
  return next();
});

app.use('/:id/*', async (c, next) => {
  const id = c.req.param('id');
  if (id === 'settings' || (await hiddenFrom(c.env.REPORTS_DB as never, c.get('auth')?.roles, [{ type: 'video', id }])).size === 0) return next();
  logger.warn('[KidsCheck] Item under a takedown refused', { userId: actorOf(c), videoId: id });
  return apiError(c, 403, 'forbidden', { error: 'Under review by the child safety team; only super admins can open it' });
});

const envOf = (c: C): KidsCheckEnv => ({
  db: c.env.SEARCH_DB as unknown as SearchDb,
  reports: c.env.REPORTS_DB as unknown as D1Like,
  videos: c.env.videos as unknown as KidsCheckEnv['videos'],
  queue: c.env.queue as Producer | undefined,
});

/** The filter's and the move's choices: reviewers have no way into the Categories API. */
const categoryChoices = () => getVideoCategories().map(({ value, label, retired, kids }) => ({ value, label, retired: retired === true, kids: kids === true }));

/** A held item: its details only for the people who may handle it, its picture for nobody here. */
function guarded<T extends { held: boolean; reasons: KidsCheckDetail['reasons'] }>(c: C, item: T): T & { restricted: boolean } {
  const restricted = item.held && !may(c, 'review:escalated');
  return { ...item, restricted, ...(restricted ? { reasons: item.reasons.filter((r) => r.code === 'child_safety').map(({ code, level }) => ({ code, level })) } : {}), ...(item.held && 'thumbnailUrl' in item ? { thumbnailUrl: null } : {}) };
}

/**
 * Step-up `when` for POST /:id/decision: calling a held video suitable. Not suitable, a body that is not JSON (400) and
 * someone who may not decide on it (403) never step up. A row that cannot be read asks for it (fail closed).
 */
export async function kidsSuitableNeedsStepUp(c: Context): Promise<boolean> {
  const suitable = await c.req.raw.clone().json().then((body) => (body as { suitable?: unknown } | null)?.suitable, () => undefined);
  if (suitable !== true || !hasPermission((c.get('auth') as AuthContext | undefined)?.roles, 'review:escalated')) return false;
  let held = true;
  try {
    held = Number((await getKidsCheck((c.env as AdminBindings).SEARCH_DB as unknown as SearchDb, c.req.param('id') ?? ''))?.safety_hold ?? 0) === 1;
  } catch (error) {
    logger.warn('[KidsCheck] Step-up check could not read the video', { videoId: c.req.param('id'), error: error instanceof Error ? error.message : String(error) });
  }
  c.set('kidsHoldSignIn', held);
  return held;
}

const loadableThumbnails = (c: C, items: StoredPicture[]) => signThumbnails(c.env as VideosClientEnv, items, actorOf(c));

app.get('/', async (c) => {
  const view = (c.req.query('view') ?? 'decide') as KidsCheckListView;
  const category = c.req.query('category') || undefined;
  const offset = Number(c.req.query('offset') ?? 0);
  if (!KIDS_CHECK_VIEWS.includes(view) || (category && !CATEGORY_SLUG_PATTERN.test(category)) || !Number.isInteger(offset) || offset < 0) return apiError(c, 400, 'invalid_request');
  const limit = pageLimit(c.req.query('limit'), 25);
  const { db } = envOf(c);
  const hide = await hiddenVideoIds(c.env.REPORTS_DB as never, c.get('auth')?.roles);
  const [page, counts] = await Promise.all([listKidsChecks(db, { view, category, limit, offset, hide }), kidsCheckCounts(db, hide)]);
  const [names, pictures] = await Promise.all([
    resolveNames(c.env.SEARCH_DB as never, { profiles: page.items.map((i) => i.decidedUser), channels: page.items.map((i) => i.channelId) }),
    loadableThumbnails(c, page.items.flatMap((i) => (i.thumbnailUrl && !i.held ? [{ id: i.videoId, thumbnailUrl: i.thumbnailUrl }] : []))),
  ]);
  return c.json({
    success: true,
    result: {
      items: page.items.map((item) => ({
        ...guarded(c, { ...item, thumbnailUrl: pictures.get(item.videoId) ?? item.thumbnailUrl }),
        channelName: (item.channelId && names.channels.get(item.channelId)) || item.channelName,
        decidedName: item.decidedUser ? (names.profiles.get(item.decidedUser) ?? null) : null,
      })),
      total: page.total,
      limit,
      offset,
      counts,
      categories: categoryChoices(),
    },
  });
});

app.get('/settings', async (c) => {
  const { reports } = envOf(c);
  const [config, usage] = await Promise.all([readKidsCheckConfig(reports), readKidsCheckUsage(reports)]);
  return c.json({ success: true, result: { config, usage, canManage: may(c, 'videos:categories') } });
});

app.put('/settings', async (c) => {
  if (!may(c, 'videos:categories')) return apiError(c, 403, 'forbidden');
  const body = (await c.req.json().catch(() => null)) as { enabled?: boolean; dailyNeuronCap?: number } | null;
  if (!body || typeof body !== 'object') return apiError(c, 400, 'invalid_request');
  const saved = await writeKidsCheckConfig(envOf(c), { ...(body.enabled !== undefined ? { enabled: body.enabled } : {}), ...(body.dailyNeuronCap !== undefined ? { dailyNeuronCap: body.dailyNeuronCap } : {}) }, actorOf(c));
  if ('error' in saved) return apiError(c, 400, 'invalid_request', { error: saved.error });
  logger.info('[KidsCheck] Settings changed', { actorId: actorOf(c), ...saved.config, woken: saved.woken });
  return c.json({ success: true, result: saved });
});

async function detail(c: C, id: string) {
  const found = await readKidsCheck(envOf(c), id);
  if (!found) return null;
  const stored = found.held ? null : found.video?.thumbnailUrl;
  const picture = stored ? (await loadableThumbnails(c, [{ id, thumbnailUrl: stored }])).get(id) : undefined;
  if (found.video && picture) found.video.thumbnailUrl = picture;
  const names = await resolveNames(c.env.SEARCH_DB as never, { profiles: [found.decidedUser, ...found.history.map((h) => h.actorId)], channels: [found.channelId] });
  const item = guarded(c, found);
  return {
    ...item,
    ...(item.held && item.video ? { video: { ...item.video, thumbnailUrl: null, ...(item.restricted ? { description: null, descriptionLocalized: null, tags: [] } : {}) } } : {}),
    ...(item.restricted ? { log: [] } : {}),
    channelName: found.channelId ? (names.channels.get(found.channelId) ?? null) : null,
    decidedName: found.decidedUser ? (names.profiles.get(found.decidedUser) ?? null) : null,
    categories: categoryChoices(),
    history: found.history.map((h) => ({ ...h, actorName: h.actorId ? (names.profiles.get(h.actorId) ?? null) : null })),
  };
}

app.get('/:id', async (c) => {
  const item = await detail(c, c.req.param('id'));
  return item ? c.json({ success: true, result: item }) : apiError(c, 404, 'not_found');
});

const STATUS = { not_found: 404, video_missing: 404, changed_since: 409, kids_category: 409, not_marked: 409, still_kids: 400, age_restricted: 409 } as const;

/**
 * api-videos drops the lists it cached, so a video found not suitable leaves them now. Best effort, after the answer:
 * they expire within 30 seconds anyway.
 */
async function dropCachedLists(c: C, videoId: string): Promise<void> {
  try {
    await callVideos(c.env as VideosClientEnv, '/changed', { method: 'POST', base: '/internal/kids-check', actorId: actorOf(c) });
  } catch (error) {
    logger.warn('[KidsCheck] api-videos did not drop its cached lists', { videoId, error: error instanceof Error ? error.message : String(error) });
  }
}

/** Runs one action on one video, then answers with the video as it is now (null: it is no longer for kids). */
async function act(c: C, action: string, run: (env: KidsCheckEnv, id: string) => Promise<KidsActionResult>) {
  const id = c.req.param('id') as string;
  const env = envOf(c);
  const before = await readKidsCheck(env, id);
  if (!before) return apiError(c, 404, 'not_found');
  if (before.held && !may(c, 'review:escalated')) return apiError(c, 403, 'forbidden');
  // Running the check again decides nothing
  const mine = action === 'recheck' ? null : ownItem({ id: actorOf(c), roles: c.get('auth')?.roles }, await videoOwner(env, id));
  if (mine?.refused) return apiError(c, 403, OWN_ITEM);
  const result = await run(mine ? { ...env, own: mine.details } : env, id);
  if ('error' in result) {
    const status = STATUS[result.error];
    return apiError(c, status, status === 404 ? 'not_found' : `kids_${result.error}`);
  }
  // A person dealt with it: a failed check, or the transcript it failed to get, is no longer waiting on the Errors page.
  // "Check again" tries a new transcript, which closes the old one's item when it is there
  if (action !== 'recheck') resolveNeedsAction(c.env as never, c.executionCtx, [kidsCheckNeedsActionKey(id), ...(before.transcriptJob && before.state !== 'waiting' ? [captionJobNeedsActionKey(before.transcriptJob)] : [])]);
  c.executionCtx.waitUntil(dropCachedLists(c, id));
  logger.info('[KidsCheck] Action', { actorId: actorOf(c), videoId: id, action });
  return c.json({ success: true, result: await detail(c, id) });
}

app.post('/:id/decision', async (c) => {
  const body = (await c.req.json().catch(() => null)) as { suitable?: unknown; contentKey?: unknown } | null;
  if (typeof body?.suitable !== 'boolean' || typeof body.contentKey !== 'string' || !body.contentKey) return apiError(c, 400, 'invalid_request');
  const { suitable, contentKey } = body as { suitable: boolean; contentKey: string };
  return act(c, suitable ? 'suitable' : 'not_suitable', (env, videoId) => decideKids(env, { videoId, contentKey, suitable, held: suitable ? c.get('kidsHoldSignIn') === true : may(c, 'review:escalated') }, actorOf(c)));
});

app.post('/:id/move', async (c) => {
  const body = (await c.req.json().catch(() => null)) as { category?: unknown } | null;
  const category = body?.category;
  if (typeof category !== 'string' || categoryAssignability(category) !== 'ok') return apiError(c, 400, 'invalid_request');
  return act(c, 'move', (env, id) => moveOutOfKids(env, id, category, actorOf(c)));
});

app.post('/:id/unmark', (c) => act(c, 'unmark', (env, id) => removeKidsMark(env, id, actorOf(c))));
app.post('/:id/recheck', (c) => act(c, 'recheck', (env, id) => recheckKids(env, id, actorOf(c))));

export default app;
