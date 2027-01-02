/**
 * /api/ads — direct ads (docs/features/ads.md).
 *
 *   GET    /                          { ads } every ad, with how often it was shown and opened
 *   POST   /                          a new ad: multipart, `ad` (AdInput as JSON), `image`, and `video` for one. It is on at once.
 *                                     One that is there already (a save that was pressed again) is saved over
 *   PUT    /:id                       the same of an ad that is there; without `image` it keeps its media. Saving turns it on
 *   POST   /:id/on                    { on }
 *   DELETE /:id                       the ad and its counts
 *   GET    /exclusions/:type/:id      { excluded } a video or channel without ads
 *   PUT    /exclusions/:type/:id      { excluded }
 *
 * ads:read reads, ads:manage changes. Every change is audited first (content:ad-<kind>:<id>) and the audit row is dropped
 * when the change fails.
 */
import { Hono, type Context } from 'hono';
import { AD_EXCLUSION_TYPES, AdInputSchema, adDayOf, type AdExclusionType, type AdInput, type AdLinkCheck, type AdsAdminState } from '@al-ummah/shared-types';
import type { AdminBindings, AuthContext } from '../base/types';
import { linkIsFine } from '../lib/ads/link-watch';
import { adView, auditFields, changesOf, readAd, readAds, rowOf, writeAd, type AdRow } from '../lib/ads/store';
import { adCounts } from '../lib/ads/totals';
import { apiError } from '../lib/api-error';
import { dropAudit, writeAudit, type AuditAction } from '../lib/content/audit';
import { callVideos, VideosError, type VideosClientEnv } from '../lib/content/videosClient';
import { logger } from '../lib/logger';
import { hasPermission, type Permission } from '../lib/roles';
import type { D1Database } from '../lib/types';
import { HttpError } from './discovery.router';

type Env = { Bindings: AdminBindings & VideosClientEnv; Variables: { auth?: AuthContext } };
type C = Context<Env>;

const app = new Hono<Env>();
const actorOf = (c: C) => c.get('auth')?.userId ?? 'unknown';
const ok = (c: C, result: unknown, status: 200 | 201 = 200) => c.json({ success: true, result }, status);

app.onError((error, c) => {
  if (error instanceof HttpError) return apiError(c, error.status as 400, error.code, { error: error.message, ...(error.fields ? { fields: error.fields } : {}) });
  if (error instanceof VideosError) {
    logger.warn('[Ads] api-videos call failed', { path: c.req.path, status: error.status, code: error.code });
    return apiError(c, (error.status >= 500 ? 502 : error.status) as 400, error.code, { error: error.message });
  }
  logger.error('[Ads] Request failed', { path: c.req.path, error: error instanceof Error ? error.message : String(error) });
  return apiError(c, 500, 'internal_error', { error: 'Internal error' });
});

app.use('*', async (c, next) => {
  const needed: Permission = c.req.method === 'GET' ? 'ads:read' : 'ads:manage';
  if (!hasPermission(c.get('auth')?.roles, needed)) {
    logger.warn('[Ads] Permission denied', { userId: actorOf(c), path: c.req.path });
    return apiError(c, 403, 'forbidden', { error: `The ${needed} permission is required` });
  }
  return next();
});

function db(c: C): D1Database {
  if (!c.env.SEARCH_DB) throw new HttpError(503, 'not_configured', 'SEARCH_DB not bound');
  return c.env.SEARCH_DB as D1Database;
}

async function audited<T>(c: C, entry: Omit<AuditAction, 'actorId'>, change: () => Promise<T>): Promise<T> {
  const auditId = await writeAudit(c.env.REPORTS_DB, { ...entry, actorId: actorOf(c) });
  try {
    return await change();
  } catch (error) {
    await dropAudit(c.env.REPORTS_DB, auditId).catch(() => undefined);
    throw error;
  }
}

app.get('/', async (c) => {
  const [rows, counts] = await Promise.all([readAds(db(c)), adCounts(c.env, Date.now())]);
  return ok(c, { ads: rows.map((r) => adView(c.env, r, counts.get(r.id))) } satisfies AdsAdminState);
});

// ---------------------------------------------------------------------------------------------------
// Saving
// ---------------------------------------------------------------------------------------------------

/** What the card says: the link works now and stays on its site. */
async function nameOf(c: C, link: string): Promise<string> {
  const check = await callVideos<AdLinkCheck>(c.env, '/ads/link-check', { method: 'POST', json: { link } });
  if (check.ok === false) throw new HttpError(400, 'invalid_request', 'This link can\'t be used', { link: check.problem });
  return check.name;
}

/** A save or a switch that met another one: the page is loaded again, and nothing was written. */
const notMeanwhile = (written: boolean) => {
  if (!written) throw new HttpError(409, 'version_conflict', 'Someone else changed this ad meanwhile');
};

const notOver = (endsAt: string | null, lastDay: string | null) => {
  if (endsAt && endsAt <= new Date().toISOString()) throw new HttpError(400, 'invalid_request', `The last day, ${lastDay}, has passed`, { lastDay: 'dates_over' });
};

async function readForm(c: C): Promise<{ input: AdInput; image: File | null; video: File | null }> {
  const form = await c.req.formData().catch(() => null);
  const file = (name: string) => {
    const value = form?.get(name);
    return value && typeof value !== 'string' ? (value as File) : null;
  };
  let raw: unknown;
  try {
    raw = JSON.parse(String(form?.get('ad')));
  } catch {
    throw new HttpError(400, 'invalid_request', 'The ad is missing');
  }
  const parsed = AdInputSchema.safeParse(raw);
  if (!parsed.success) throw new HttpError(400, 'invalid_request', 'Some fields need attention', Object.fromEntries(parsed.error.issues.map((i) => [String(i.path[0] ?? 'form'), i.message])));
  return { input: parsed.data, image: file('image'), video: file('video') };
}

async function save(c: C, before: AdRow | null, { input, image, video }: Awaited<ReturnType<typeof readForm>>): Promise<AdRow> {
  if (!image && !before) throw new HttpError(400, 'invalid_request', 'Choose a picture or a video', { media: 'required' });
  const now = new Date().toISOString();
  const row = rowOf(input, '', { image_key: before?.image_key ?? '', video_key: before?.video_key ?? null }, now);
  notOver(row.ends_at, input.lastDay);
  row.name = await nameOf(c, input.link);
  if (image) {
    const form = new FormData();
    form.set('image', image);
    if (video) form.set('video', video);
    const stored = await callVideos<{ imageKey: string; videoKey: string | null }>(c.env, '/ads/media', { method: 'POST', form, actorId: actorOf(c) });
    row.image_key = stored.imageKey;
    row.video_key = stored.videoKey;
  }
  const write = async () => notMeanwhile(await writeAd(db(c), row, before, actorOf(c)));
  const [was, is] = [before && auditFields(before), auditFields(row)];
  const changed = (Object.keys(is) as (keyof typeof is)[]).filter((k) => !was || JSON.stringify(was[k]) !== JSON.stringify(is[k]));
  const only = (fields: object) => Object.fromEntries(Object.entries(fields).filter(([k]) => (changed as string[]).includes(k)));
  if (!changed.length) await write();
  else await audited(c, { kind: 'ad-item', id: row.id, action: was ? 'ads.edit' : 'ads.create', details: { name: row.name, ...only(is) }, ...(was ? { previous: only(was) } : {}) }, write);
  await linkIsFine(c.env, row.id);
  return row;
}

async function adOr404(c: C): Promise<AdRow> {
  const row = await readAd(db(c), c.req.param('id')!);
  if (!row) throw new HttpError(404, 'not_found', 'No such ad');
  return row;
}

app.post('/', async (c) => {
  const form = await readForm(c);
  const row = await save(c, await readAd(db(c), form.input.id), form);
  return ok(c, { ad: adView(c.env, row) }, 201);
});

app.put('/:id', async (c) => {
  const before = await adOr404(c);
  const form = await readForm(c);
  return ok(c, { ad: adView(c.env, await save(c, before, { ...form, input: { ...form.input, id: before.id } })) });
});

app.post('/:id/on', async (c) => {
  const { on } = ((await c.req.json().catch(() => null)) ?? {}) as { on?: unknown };
  if (typeof on !== 'boolean') throw new HttpError(400, 'invalid_request', 'on is true or false');
  const row = await adOr404(c);
  if (on) {
    notOver(row.ends_at, row.ends_at && adDayOf(Date.parse(row.ends_at) - 1));
    await nameOf(c, row.link_url);
  }
  if (on === (row.enabled === 1)) return ok(c, { ad: adView(c.env, row) });
  const now = new Date().toISOString();
  await audited(c, { kind: 'ad-item', id: row.id, action: on ? 'ads.turn-on' : 'ads.turn-off', details: { name: row.name } }, async () =>
    on
      // Only the ad whose link was just looked at. Turning off always works
      ? notMeanwhile(changesOf(await db(c).prepare('UPDATE ads SET enabled = 1, link_checked_at = ?1, link_failures = 0, updated_at = ?1 WHERE id = ?2 AND updated_at = ?3').bind(now, row.id, row.updated_at).run()) > 0)
      : void (await db(c).prepare('UPDATE ads SET enabled = 0, updated_at = ? WHERE id = ?').bind(now, row.id).run()));
  if (on) await linkIsFine(c.env, row.id);
  return ok(c, { ad: adView(c.env, { ...row, enabled: on ? 1 : 0 }) });
});

app.delete('/:id', async (c) => {
  const row = await adOr404(c);
  await audited(c, { kind: 'ad-item', id: row.id, action: 'ads.delete', details: { name: row.name }, previous: auditFields(row) }, () =>
    db(c).batch([db(c).prepare('DELETE FROM ads WHERE id = ?').bind(row.id), db(c).prepare('DELETE FROM ad_daily_totals WHERE ad_id = ?').bind(row.id)]));
  await linkIsFine(c.env, row.id);
  return ok(c, { id: row.id });
});

// ---------------------------------------------------------------------------------------------------
// Videos and channels without ads
// ---------------------------------------------------------------------------------------------------

const exclusionParams = (c: C): { type: AdExclusionType; id: string } => {
  const { type, id } = c.req.param() as { type: string; id: string };
  if (!(AD_EXCLUSION_TYPES as readonly string[]).includes(type) || id.length > 200) throw new HttpError(404, 'not_found', 'A video or a channel');
  return { type: type as AdExclusionType, id };
};
const isExcluded = async (d: D1Database, type: AdExclusionType, id: string) => !!(await d.prepare('SELECT 1 AS x FROM ad_exclusions WHERE entity_type = ? AND entity_id = ?').bind(type, id).first());

app.get('/exclusions/:type/:id', async (c) => {
  const { type, id } = exclusionParams(c);
  return ok(c, { excluded: await isExcluded(db(c), type, id) });
});

app.put('/exclusions/:type/:id', async (c) => {
  const { type, id } = exclusionParams(c);
  const { excluded } = ((await c.req.json().catch(() => null)) ?? {}) as { excluded?: unknown };
  if (typeof excluded !== 'boolean') throw new HttpError(400, 'invalid_request', 'excluded is true or false');
  const d = db(c);
  if (excluded !== (await isExcluded(d, type, id))) {
    await audited(c, { kind: 'ad-exclusion', id: `${type}:${id}`, action: excluded ? 'ads.exclude' : 'ads.include' }, () =>
      excluded
        ? d.prepare('INSERT OR IGNORE INTO ad_exclusions (entity_type, entity_id, created_by, created_at) VALUES (?, ?, ?, ?)').bind(type, id, actorOf(c), new Date().toISOString()).run()
        : d.prepare('DELETE FROM ad_exclusions WHERE entity_type = ? AND entity_id = ?').bind(type, id).run());
  }
  return ok(c, { excluded });
});

export default app;
