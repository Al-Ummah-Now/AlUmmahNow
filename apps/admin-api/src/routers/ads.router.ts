/**
 * /api/ads — our own ads (wiki AUN-ADS; docs/features/ads.md §The admin).
 *
 *   GET    /                           { canManage, switchOn, platforms }
 *   PUT    /platforms/:platform        { enabled } the platforms that get ads while the switch is on
 *   GET    /sponsors?cursor&limit&deleted=1
 *   POST   /sponsors                   AdSponsorInput
 *   PUT    /sponsors/:id               AdSponsorInput + updatedAt. Ads already written keep the names they had
 *   DELETE /sponsors/:id               only without campaigns; POST /sponsors/:id/restore
 *   POST   /sponsors/:id/accept        { reason } a sponsor that was refused after a report can have ads again
 *   GET    /campaigns?state&sponsorId&cursor&limit&deleted=1
 *   GET    /campaigns/:id              the list also has `totals`: shown and opened of each, up to last night
 *   GET    /campaigns/:id/results      AdResults: over all its versions, by day, place, language and platform, with today
 *   POST   /campaigns                  AdCampaignInput → a draft
 *   PUT    /campaigns/:id              AdCampaignInput + updatedAt (of the copy that was edited) → a new version. What is
 *                                      approved keeps showing until the new version is approved
 *   DELETE /campaigns/:id              not while it is approved and its dates run; POST /campaigns/:id/restore
 *   POST   /campaigns/:id/propose      { revision, reason } ask another admin to approve this version; also how a stopped
 *                                      campaign starts again. Decided under /api/workflows/requests/:id
 *   POST   /campaigns/:id/stop         { reason } at once, without an approval
 *   POST   /images                     a picture (form field "photo") → { key, url }
 *   GET    /exclusions?cursor&limit    videos and channels without ads
 *   POST   /exclusions                 { type, target, reason } (target: id, link or @handle)
 *   DELETE /exclusions/:type/:id
 *   GET    /history?id&limit           the latest changes, or those of one sponsor or campaign, and the names of what they are about
 *
 * ads:read reads, ads:manage changes. Every change is audited first (content:ad-<kind>:<id>) and the audit row is dropped
 * when the change fails. Nothing here makes an ad visible: that is an approval.
 */
import { Hono, type Context } from 'hono';
import {
  AD_CAMPAIGN_ID,
  AD_CAMPAIGN_STATES,
  AD_EXCLUSION_TYPES,
  AD_LIMITS,
  AD_PLATFORMS,
  AD_PLATFORMS_OPEN,
  AdCampaignInputSchema,
  AdSponsorInputSchema,
  adLinkProblem,
  isAdPlatform,
  newAdCampaignId,
  readFeatureSwitches,
  type AdCampaignInput,
  type AdCampaignState,
  type AdCampaignView,
  type AdExclusionType,
  type AdExclusionView,
  type AdLinkCheck,
  type AdPlatform,
  type AdPlatformView,
  type AdsAdminState,
  type AdSponsorInput,
} from '@al-ummah/shared-types';
import type { AdminBindings, AuthContext } from '../base/types';
import { apiError } from '../lib/api-error';
import {
  auditFields,
  auditFieldsOf,
  campaignViews,
  changedFields,
  listCampaigns,
  listSponsors,
  newSponsorId,
  ofSponsorSql,
  readCampaign,
  readSponsor,
  revisionStatements,
  SPONSOR_AS_READ_SQL,
  sponsorView,
  stopStatement,
  WAITING_SQL,
  type CampaignRow,
  type SponsorRow,
} from '../lib/ads/campaigns';
import { campaignResults, storedTotals } from '../lib/ads/totals';
import { dropAudit, readAudit, writeAudit, type AuditAction } from '../lib/content/audit';
import { callVideos, VideosError, type VideosClientEnv } from '../lib/content/videosClient';
import { logger } from '../lib/logger';
import { hasPermission, type Permission } from '../lib/roles';
import type { D1Database } from '../lib/types';
import { pageLimit } from '../middleware/page-limit';
import { AD_APPROVAL_TYPE, closeAdRequests } from '../lib/workflows/ad-actions';
import { describeKey } from '../lib/audit/feed';
import { proposeChange, WorkflowError } from '../lib/workflows/engine';
import { stepUpAnswer } from '../middleware/passkeys';
import { HttpError, namesOf, resolveTarget } from './discovery.router';
import { workflowCtx } from './workflows.router';

type Env = { Bindings: AdminBindings & VideosClientEnv; Variables: { auth?: AuthContext } };
type C = Context<Env>;

const app = new Hono<Env>();
const actorOf = (c: C) => c.get('auth')?.userId ?? 'unknown';
const ok = (c: C, result: unknown, status: 200 | 201 = 200) => c.json({ success: true, result }, status);
const isUnique = (error: unknown) => /UNIQUE|constraint/i.test(String((error as Error)?.message ?? error));

app.onError((error, c) => {
  if (error instanceof HttpError) return apiError(c, error.status as 400, error.code, { error: error.message, ...(error.fields ? { fields: error.fields } : {}) });
  if (error instanceof WorkflowError) return apiError(c, error.status, error.code, error.extra as never);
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

async function jsonBody(c: C): Promise<Record<string, unknown>> {
  const parsed: unknown = await c.req.json().catch(() => null);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new HttpError(400, 'invalid_request', 'A JSON object is required');
  return parsed as Record<string, unknown>;
}

interface Checked<T> {
  success: boolean;
  data?: T;
  error?: { issues: readonly { path: readonly PropertyKey[]; code: string; message: string }[] };
}

/** The checked input, or a 400 that names each wrong field and why. */
function checked<T>(result: Checked<T>): T {
  if (result.success) return result.data as T;
  const fields: Record<string, string> = {};
  for (const issue of result.error?.issues ?? []) fields[issue.path.join('.') || 'body'] ??= issue.code === 'custom' ? issue.message : issue.code;
  throw new HttpError(400, 'invalid_request', 'Some fields are not right', fields);
}

const changedRows = (r: unknown) => Number((r as { meta?: { changes?: number } } | undefined)?.meta?.changes ?? 0);

function reasonOf(input: Record<string, unknown>): string {
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (!reason || reason.length > AD_LIMITS.reason) throw new HttpError(400, 'invalid_reason', `A reason of at most ${AD_LIMITS.reason} characters is required`, { reason: reason ? 'too_big' : 'required' });
  return reason;
}

// ---------------------------------------------------------------------------------------------------
// The page, the platforms
// ---------------------------------------------------------------------------------------------------

async function platformViews(d: D1Database): Promise<AdPlatformView[]> {
  const { results = [] } = await d.prepare('SELECT platform, enabled, updated_by, updated_at FROM ad_platforms').all<{ platform: AdPlatform; enabled: number; updated_by: string; updated_at: string }>();
  return AD_PLATFORMS.map((platform) => {
    const row = results.find((r) => r.platform === platform);
    const open = AD_PLATFORMS_OPEN.includes(platform);
    return { platform, open, enabled: open && row?.enabled === 1, updatedBy: row?.updated_by ?? null, updatedAt: row?.updated_at ?? null };
  });
}

app.get('/', async (c) => {
  const [switches, platforms] = await Promise.all([readFeatureSwitches(c.env as never, {}, { fresh: true }), platformViews(db(c))]);
  const state: AdsAdminState = { canManage: hasPermission(c.get('auth')?.roles, 'ads:manage'), switchOn: switches.effective.ads, platforms };
  return ok(c, state);
});

app.put('/platforms/:platform', async (c) => {
  const d = db(c);
  const platform = c.req.param('platform');
  const { enabled } = await jsonBody(c);
  if (!isAdPlatform(platform)) throw new HttpError(404, 'not_found', 'No such platform');
  if (typeof enabled !== 'boolean') throw new HttpError(400, 'invalid_request', 'enabled must be true or false', { enabled: 'invalid_type' });
  if (enabled && !AD_PLATFORMS_OPEN.includes(platform)) throw new HttpError(409, 'platform_not_open', 'This platform waits for its store');
  const before = (await platformViews(d)).find((p) => p.platform === platform)!;
  if (before.enabled !== enabled) {
    await audited(c, { kind: 'ad-platform', id: platform, action: enabled ? 'ads.platform-on' : 'ads.platform-off', previous: { enabled: before.enabled }, details: { enabled } }, () =>
      d
        .prepare('INSERT INTO ad_platforms (platform, enabled, updated_by, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (platform) DO UPDATE SET enabled = excluded.enabled, updated_by = excluded.updated_by, updated_at = excluded.updated_at')
        .bind(platform, enabled ? 1 : 0, actorOf(c), new Date().toISOString())
        .run(),
    );
  }
  return ok(c, { platforms: await platformViews(d) });
});

// ---------------------------------------------------------------------------------------------------
// Sponsors
// ---------------------------------------------------------------------------------------------------

async function sponsorOr404(c: C, id = c.req.param('id') ?? ''): Promise<SponsorRow> {
  const row = await readSponsor(db(c), id);
  if (!row) throw new HttpError(404, 'not_found', 'No such sponsor');
  return row;
}

const sponsorFields = (r: SponsorRow): AdSponsorInput => ({ nameEn: r.name_en, nameAr: r.name_ar, website: r.website, kind: r.kind, internalNote: r.internal_note });

app.get('/sponsors', async (c) =>
  ok(c, await listSponsors(db(c), { deleted: c.req.query('deleted') === '1', cursor: c.req.query('cursor') ?? null, limit: pageLimit(c.req.query('limit'), 25) })));

app.get('/sponsors/:id', async (c) => ok(c, { sponsor: sponsorView(await sponsorOr404(c)) }));

app.post('/sponsors', async (c) => {
  const d = db(c);
  const input = checked<AdSponsorInput>(AdSponsorInputSchema.safeParse(await jsonBody(c)));
  const id = newSponsorId();
  const at = new Date().toISOString();
  await audited(c, { kind: 'ad-sponsor', id, action: 'ads.sponsor-create', details: { ...input } }, () =>
    d
      .prepare('INSERT INTO ad_sponsors (id, name_en, name_ar, website, kind, internal_note, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(id, input.nameEn, input.nameAr, input.website, input.kind, input.internalNote, actorOf(c), at, at)
      .run(),
  );
  return ok(c, { sponsor: sponsorView(await sponsorOr404(c, id)) }, 201);
});

app.put('/sponsors/:id', async (c) => {
  const d = db(c);
  const { updatedAt, ...rest } = await jsonBody(c);
  const input = checked<AdSponsorInput>(AdSponsorInputSchema.safeParse(rest));
  const row = await sponsorOr404(c);
  if (row.deleted_at) throw new HttpError(409, 'deleted', 'Restore the sponsor first');
  const conflict = () => new HttpError(409, 'version_conflict', 'Someone else changed this sponsor');
  if (row.updated_at !== updatedAt) throw conflict();
  const change = changedFields(sponsorFields(row), input);
  if (Object.keys(change.details).length) {
    const at = after(row.updated_at);
    await audited(c, { kind: 'ad-sponsor', id: row.id, action: 'ads.sponsor-edit', ...change }, async () => {
      const done = await d
        .prepare('UPDATE ad_sponsors SET name_en = ?, name_ar = ?, website = ?, kind = ?, internal_note = ?, updated_at = ? WHERE id = ? AND updated_at = ? AND deleted_at IS NULL')
        .bind(input.nameEn, input.nameAr, input.website, input.kind, input.internalNote, at, row.id, row.updated_at)
        .run();
      if (!changedRows(done)) throw conflict();
    });
  }
  return ok(c, { sponsor: sponsorView(await sponsorOr404(c)) });
});

app.delete('/sponsors/:id', async (c) => {
  const d = db(c);
  const row = await sponsorOr404(c);
  if (!row.deleted_at) {
    await audited(c, { kind: 'ad-sponsor', id: row.id, action: 'ads.sponsor-delete', previous: { name: row.name_en } }, async () => {
      const done = await d
        .prepare(`UPDATE ad_sponsors SET deleted_at = ?, deleted_by = ? WHERE id = ? AND NOT EXISTS (SELECT 1 FROM ad_campaigns WHERE ${ofSponsorSql('ad_sponsors.id')} AND deleted_at IS NULL)`)
        .bind(new Date().toISOString(), actorOf(c), row.id)
        .run();
      if (!changedRows(done)) throw new HttpError(409, 'sponsor_has_campaigns', 'Delete its campaigns first');
    });
  }
  return ok(c, { sponsor: sponsorView(await sponsorOr404(c)) });
});

app.post('/sponsors/:id/restore', async (c) => {
  const row = await sponsorOr404(c);
  if (row.deleted_at) {
    await audited(c, { kind: 'ad-sponsor', id: row.id, action: 'ads.sponsor-restore', details: { name: row.name_en } }, () =>
      db(c).prepare('UPDATE ad_sponsors SET deleted_at = NULL, deleted_by = NULL WHERE id = ?').bind(row.id).run());
  }
  return ok(c, { sponsor: sponsorView(await sponsorOr404(c)) });
});

/** Takes a refusal back. Its stopped campaigns stay stopped: each starts again with an approval. */
app.post('/sponsors/:id/accept', async (c) => {
  const reason = reasonOf(await jsonBody(c));
  const row = await sponsorOr404(c);
  if (row.refused_at) {
    await audited(c, { kind: 'ad-sponsor', id: row.id, action: 'ads.sponsor-accept', previous: { reason: row.refuse_reason }, details: { name: row.name_en, reason } }, () =>
      db(c).prepare('UPDATE ad_sponsors SET refused_at = NULL, refused_by = NULL, refuse_reason = NULL, updated_at = ? WHERE id = ?').bind(after(row.updated_at), row.id).run());
  }
  return ok(c, { sponsor: sponsorView(await sponsorOr404(c)) });
});

// ---------------------------------------------------------------------------------------------------
// Campaigns
// ---------------------------------------------------------------------------------------------------

async function campaignOr404(c: C, id = c.req.param('id') ?? ''): Promise<CampaignRow> {
  const row = await readCampaign(db(c), id);
  if (!row) throw new HttpError(404, 'not_found', 'No such campaign');
  return row;
}

async function campaignView(c: C, row: CampaignRow): Promise<AdCampaignView> {
  return (await campaignViews(c.env, db(c), [row], Date.now()))[0]!;
}

/** The sponsor an ad can be written for now. */
async function usableSponsor(c: C, id: string): Promise<SponsorRow> {
  const sponsor = await readSponsor(db(c), id);
  if (!sponsor || sponsor.deleted_at) throw new HttpError(400, 'invalid_request', 'Choose a sponsor', { sponsorId: 'not_found' });
  if (sponsor.refused_at) throw new HttpError(400, 'invalid_request', 'This sponsor was refused', { sponsorId: 'refused' });
  return sponsor;
}

/**
 * What the address alone says, then api-videos opens it. Returns whether the page itself was seen: a site may turn our
 * checker away, and the form then asks the admin to open the link.
 */
async function checkLink(c: C, url: string, sponsor: SponsorRow): Promise<{ seen: boolean }> {
  const link = { url, website: sponsor.website, kind: sponsor.kind };
  // Our own store pages need the brand's app list, which api-videos reads: 'store' is its to decide
  const early = adLinkProblem(url, link);
  const check: AdLinkCheck = early && early !== 'store' ? { ok: false, problem: early, status: null } : await callVideos<AdLinkCheck>(c.env, '/ads/link-check', { method: 'POST', json: link });
  if (check.ok === false) throw new HttpError(400, 'ad_link_refused', 'This link can\'t be used', { linkUrl: check.problem });
  return { seen: check.seen };
}

/** The picture is one that was stored here, in this environment. */
async function checkPicture(c: C, key: string): Promise<void> {
  const { stored } = await callVideos<{ stored: boolean }>(c.env, '/ads/images/check', { method: 'POST', json: { key } });
  if (!stored) throw new HttpError(400, 'invalid_request', 'Upload the picture again', { imageKey: 'not_found' });
}

const sponsorNow = (s: SponsorRow) => ({ nameEn: s.name_en, nameAr: s.name_ar, website: s.website, kind: s.kind });
/** Always later than the one it replaces, so comparing them can't miss two edits in one millisecond. */
const after = (updatedAt: string) => new Date(Math.max(Date.now(), Date.parse(updatedAt) + 1)).toISOString();

app.get('/campaigns', async (c) => {
  const state = c.req.query('state');
  if (state && !(AD_CAMPAIGN_STATES as readonly string[]).includes(state)) throw new HttpError(400, 'invalid_request', 'Unknown state', { state: 'invalid_value' });
  const page = await listCampaigns(
    c.env,
    db(c),
    { state: (state as AdCampaignState | undefined) || null, sponsorId: c.req.query('sponsorId') || null, deleted: c.req.query('deleted') === '1', cursor: c.req.query('cursor') ?? null, limit: pageLimit(c.req.query('limit'), 25) },
    Date.now(),
  );
  return ok(c, { ...page, totals: await storedTotals(db(c), page.items.map((i) => i.id)) });
});

app.get('/campaigns/:id', async (c) => ok(c, { campaign: await campaignView(c, await campaignOr404(c)) }));

app.get('/campaigns/:id/results', async (c) => {
  const row = await campaignOr404(c);
  return ok(c, { results: await campaignResults(c.env, row.id, Date.now()) });
});

app.post('/campaigns', async (c) => {
  const d = db(c);
  const { id: sent, ...rest } = await jsonBody(c);
  const input = checked<AdCampaignInput>(AdCampaignInputSchema.safeParse(rest));
  if (sent !== undefined && !(typeof sent === 'string' && AD_CAMPAIGN_ID.test(sent))) throw new HttpError(400, 'invalid_request', "The id is not a campaign's", { id: 'invalid_value' });
  const id = (sent as string | undefined) ?? newAdCampaignId();
  const sponsor = await usableSponsor(c, input.sponsorId);
  const link = await checkLink(c, input.linkUrl, sponsor);
  await checkPicture(c, input.imageKey);
  const at = new Date().toISOString();
  const actor = actorOf(c);
  /** The same form saved before, and only its answer was lost: what was stored, for the form to save over. */
  const savedBefore = async () => {
    const row = await readCampaign(d, id);
    if (!row) return null;
    // `updated_at`: a new name alone makes no new version
    if (row.created_by !== actor || row.revision !== 1 || row.updated_at !== row.created_at || row.deleted_at) throw new HttpError(409, 'version_conflict', 'This campaign was saved and changed meanwhile');
    return ok(c, { campaign: await campaignView(c, row), link, repeated: true });
  };
  const before = await savedBefore();
  if (before) return before;
  try {
    await audited(c, { kind: 'ad-campaign', id, action: 'ads.campaign-create', details: auditFields(input, sponsorNow(sponsor)) }, async () => {
      const done = await d.batch([
        d
          .prepare(`INSERT INTO ad_campaigns (id, sponsor_id, name, created_by, created_at, updated_at) SELECT ?, ?, ?, ?, ?, ? WHERE ${SPONSOR_AS_READ_SQL}`)
          .bind(id, sponsor.id, input.name, actor, at, at, sponsor.id, sponsor.updated_at),
        ...revisionStatements(d, id, 1, input, sponsor, actor, at),
      ]);
      if (!changedRows(done[0])) {
        await usableSponsor(c, sponsor.id);
        throw new HttpError(409, 'version_conflict', 'Someone else changed this sponsor');
      }
    });
  } catch (error) {
    // Pressed twice: the other one was written in the same moment
    const first = isUnique(error) ? await savedBefore() : null;
    if (first) return first;
    throw error;
  }
  return ok(c, { campaign: await campaignView(c, await campaignOr404(c, id)), link }, 201);
});

app.put('/campaigns/:id', async (c) => {
  const d = db(c);
  const { updatedAt, ...rest } = await jsonBody(c);
  const input = checked<AdCampaignInput>(AdCampaignInputSchema.safeParse(rest));
  const conflict = () => new HttpError(409, 'version_conflict', 'Someone else changed this campaign');
  /** The campaign and the sponsor as they are now, when this edit may be written over them; else why not. */
  const editable = async () => {
    const row = await campaignOr404(c);
    if (row.deleted_at) throw new HttpError(409, 'deleted', 'Restore the campaign first');
    const before = await campaignView(c, row);
    if (row.updated_at !== updatedAt) {
      // This very edit was stored and only its answer was lost: nothing is left to write
      const s = await readSponsor(d, input.sponsorId);
      if (!s || Object.keys(changedFields(auditFieldsOf(before), auditFields(input, sponsorNow(s))).details).length) throw conflict();
    }
    // What waits for an approval is what the approver reads: it stays as it is until it is decided or withdrawn
    if (before.requestId) throw new HttpError(409, 'change_pending', 'This campaign waits for approval');
    return { row, before, sponsor: await usableSponsor(c, input.sponsorId) };
  };
  const { row, before, sponsor } = await editable();
  // The sponsor too: one renamed since the last version makes a new one
  const change = changedFields(auditFieldsOf(before), auditFields(input, sponsorNow(sponsor)));
  const edited = Object.keys(change.details);
  if (!edited.length) return ok(c, { campaign: before, link: null });
  const actor = actorOf(c);
  // The name is only for us: changing it alone needs no new version and no approval
  const nameOnly = edited.every((k) => k === 'name');
  const link = nameOnly ? null : await checkLink(c, input.linkUrl, sponsor);
  if (change.details.imageKey) await checkPicture(c, input.imageKey);
  const at = after(row.updated_at);
  const next = nameOnly ? row.revision : row.revision + 1;
  await audited(c, { kind: 'ad-campaign', id: row.id, action: 'ads.campaign-edit', details: { version: next, ...change.details }, previous: { version: row.revision, ...change.previous } }, async () => {
    try {
      // Following the link takes seconds: everything that was checked before it is a condition of the write
      const done = await d.batch([
        d
          .prepare(`UPDATE ad_campaigns SET sponsor_id = ?, name = ?, revision = ?, updated_at = ? WHERE id = ? AND updated_at = ? AND deleted_at IS NULL AND NOT ${WAITING_SQL} AND ${SPONSOR_AS_READ_SQL}`)
          .bind(sponsor.id, input.name, next, at, row.id, row.updated_at, sponsor.id, sponsor.updated_at),
        ...(nameOnly ? [] : revisionStatements(d, row.id, next, input, sponsor, actor, at)),
      ]);
      if (!changedRows(done[0])) {
        await editable();
        throw conflict();
      }
    } catch (error) {
      // Two people saved the same version: the second one's batch wrote nothing
      throw isUnique(error) ? conflict() : error;
    }
  });
  return ok(c, { campaign: await campaignView(c, await campaignOr404(c)), link });
});

app.delete('/campaigns/:id', async (c) => {
  const row = await campaignOr404(c);
  if (!row.deleted_at) {
    const conflict = () => new HttpError(409, 'version_conflict', 'Someone else changed this campaign');
    // The page the admin has open may be older than someone else's edit
    if (row.updated_at !== c.req.query('updatedAt')) throw conflict();
    const view = await campaignView(c, row);
    if (view.requestId) throw new HttpError(409, 'change_pending', 'This campaign waits for approval');
    await audited(c, { kind: 'ad-campaign', id: row.id, action: 'ads.campaign-delete', previous: { name: row.name } }, async () => {
      const now = new Date().toISOString();
      const at = after(row.updated_at);
      // Stopping says why, so a campaign that shows or will show is stopped first
      const done = await db(c)
        .prepare(`UPDATE ad_campaigns SET deleted_at = ?, deleted_by = ?, updated_at = ? WHERE id = ? AND updated_at = ? AND deleted_at IS NULL AND NOT (status = 'approved' AND ends_at > ?) AND NOT ${WAITING_SQL}`)
        .bind(at, actorOf(c), at, row.id, row.updated_at, now)
        .run();
      if (changedRows(done)) return;
      const current = await campaignOr404(c);
      if (current.updated_at !== row.updated_at) throw conflict();
      if ((await campaignView(c, current)).requestId) throw new HttpError(409, 'change_pending', 'This campaign waits for approval');
      throw new HttpError(409, 'stop_first', 'Stop the campaign first');
    });
  }
  return ok(c, { campaign: await campaignView(c, await campaignOr404(c)) });
});

app.post('/campaigns/:id/restore', async (c) => {
  const row = await campaignOr404(c);
  if (row.deleted_at) {
    await audited(c, { kind: 'ad-campaign', id: row.id, action: 'ads.campaign-restore', details: { name: row.name } }, async () => {
      const done = await db(c)
        .prepare(`UPDATE ad_campaigns SET deleted_at = NULL, deleted_by = NULL, updated_at = ? WHERE id = ? AND NOT EXISTS (SELECT 1 FROM ad_sponsors s WHERE s.deleted_at IS NOT NULL AND ${ofSponsorSql('s.id')})`)
        .bind(after(row.updated_at), row.id)
        .run();
      if (!changedRows(done)) throw new HttpError(409, 'sponsor_deleted', 'Restore its sponsor first');
    });
  }
  return ok(c, { campaign: await campaignView(c, await campaignOr404(c)) });
});

app.post('/campaigns/:id/propose', async (c) => {
  const input = await jsonBody(c);
  const reason = reasonOf(input);
  const row = await campaignOr404(c);
  if (row.deleted_at) throw new HttpError(409, 'deleted', 'Restore the campaign first');
  if (row.revision !== input.revision) throw new HttpError(409, 'version_conflict', 'Someone else changed this campaign');
  const view = await campaignView(c, row);
  if (view.requestId) throw new HttpError(409, 'change_pending', 'This campaign waits for approval');
  if (row.status === 'approved' && row.approved_revision === row.revision) throw new HttpError(409, 'already_approved', 'This version is approved');
  if (Date.parse(view.latest.endsAt) <= Date.now()) throw new HttpError(409, 'dates_over', 'Its last day has passed');
  const sponsor = await usableSponsor(c, view.latest.sponsor.id);
  // The sponsor's page may have changed since it was saved
  const link = await checkLink(c, view.latest.linkUrl, { ...sponsor, website: view.latest.sponsor.website, kind: view.latest.sponsor.kind });
  const ctx = workflowCtx(c.env as never, { steppedUp: stepUpAnswer(c as never) === null });
  const actor = await ctx.directory.actor(actorOf(c), c.get('auth')?.roles ?? []);
  const outcome = await proposeChange(ctx, actor, { type: AD_APPROVAL_TYPE, payload: { campaignId: row.id, revision: row.revision, status: row.status, stoppedAt: row.stopped_at }, reason });
  if (outcome.status !== 'pending_approval') throw new Error('An ad was approved without an approver');
  return c.json({ success: true, result: { campaign: await campaignView(c, await campaignOr404(c)), request: outcome.request, link } }, 202);
});

app.post('/campaigns/:id/stop', async (c) => {
  const reason = reasonOf(await jsonBody(c));
  const row = await campaignOr404(c);
  await audited(c, { kind: 'ad-campaign', id: row.id, action: 'ads.campaign-stop', details: { reason } }, async () => {
    const at = new Date().toISOString();
    const done = await stopStatement(db(c), { where: 'id = ?', args: [row.id] }, { actor: actorOf(c), reason, at }).run();
    if (!changedRows(done)) throw new HttpError(409, 'not_running', 'Only a campaign that shows or will show can be stopped');
  });
  await closeAdRequests(workflowCtx(c.env as never), [row.id]);
  return ok(c, { campaign: await campaignView(c, await campaignOr404(c)) });
});

app.post('/images', async (c) => {
  const photo = (await c.req.formData().catch(() => null))?.get('photo');
  if (!photo || typeof photo === 'string') throw new HttpError(400, 'no_file', 'Choose a picture', { photo: 'required' });
  const form = new FormData();
  form.set('photo', photo);
  return ok(c, await callVideos<{ key: string; url: string }>(c.env, '/ads/images', { method: 'POST', form, actorId: actorOf(c) }), 201);
});

// ---------------------------------------------------------------------------------------------------
// Where ads are off
// ---------------------------------------------------------------------------------------------------

const isExclusionType = (v: unknown): v is AdExclusionType => (AD_EXCLUSION_TYPES as readonly unknown[]).includes(v);

interface ExclusionRow {
  entity_type: AdExclusionType;
  entity_id: string;
  reason: string;
  created_by: string;
  created_at: string;
}

async function exclusionViews(d: D1Database, rows: readonly ExclusionRow[]): Promise<AdExclusionView[]> {
  const names = await namesOf(d as never, rows.map((r) => ({ kind: r.entity_type, id: r.entity_id })));
  return rows.map((r) => {
    const named = names.get(`${r.entity_type}:${r.entity_id}`);
    return { type: r.entity_type, id: r.entity_id, title: named?.title ?? null, titleLocalized: named?.titleLocalized ?? null, reason: r.reason, createdBy: r.created_by, createdAt: r.created_at };
  });
}

app.get('/exclusions', async (c) => {
  const d = db(c);
  const limit = pageLimit(c.req.query('limit'), 25);
  const [at, type, id] = (c.req.query('cursor') ?? '').split('|');
  const paged = at && isExclusionType(type) && id;
  const { results = [] } = await d
    .prepare(`SELECT entity_type, entity_id, reason, created_by, created_at FROM ad_exclusions ${paged ? 'WHERE (created_at, entity_type, entity_id) < (?, ?, ?)' : ''} ORDER BY created_at DESC, entity_type DESC, entity_id DESC LIMIT ?`)
    .bind(...(paged ? [at, type, id] : []), limit + 1)
    .all<ExclusionRow>();
  const page = results.slice(0, limit);
  const last = page[page.length - 1];
  return ok(c, { items: await exclusionViews(d, page), next: results.length > limit && last ? `${last.created_at}|${last.entity_type}|${last.entity_id}` : null });
});

app.post('/exclusions', async (c) => {
  const d = db(c);
  const input = await jsonBody(c);
  const type = input.type;
  if (!isExclusionType(type)) throw new HttpError(400, 'invalid_request', 'A video or a channel', { type: 'invalid_value' });
  const reason = reasonOf(input);
  const id = await resolveTarget(d as never, type, input.target);
  const row: ExclusionRow = { entity_type: type, entity_id: id, reason, created_by: actorOf(c), created_at: new Date().toISOString() };
  await audited(c, { kind: 'ad-exclusion', id: `${type}:${id}`, action: 'ads.exclude', details: { reason } }, async () => {
    try {
      await d.prepare('INSERT INTO ad_exclusions (entity_type, entity_id, reason, created_by, created_at) VALUES (?, ?, ?, ?, ?)').bind(type, id, reason, row.created_by, row.created_at).run();
    } catch (error) {
      throw isUnique(error) ? new HttpError(409, 'already_excluded', 'Ads are already off there', { target: 'already_excluded' }) : error;
    }
  });
  return ok(c, { exclusion: (await exclusionViews(d, [row]))[0] }, 201);
});

app.delete('/exclusions/:type/:id', async (c) => {
  const d = db(c);
  const { type, id } = c.req.param();
  if (!isExclusionType(type)) throw new HttpError(404, 'not_found', 'No such entry');
  const row = await d.prepare('SELECT reason FROM ad_exclusions WHERE entity_type = ? AND entity_id = ?').bind(type, id).first<{ reason: string }>();
  if (!row) throw new HttpError(404, 'not_found', 'No such entry');
  await audited(c, { kind: 'ad-exclusion', id: `${type}:${id}`, action: 'ads.include', previous: { reason: row.reason } }, () =>
    d.prepare('DELETE FROM ad_exclusions WHERE entity_type = ? AND entity_id = ?').bind(type, id).run());
  return ok(c, { type, id });
});

/** The names of the sponsors and campaigns a history is about, by `<kind>:<id>`; deleted ones too. */
async function historyNames(d: D1Database, targets: readonly { kind: string; id: string }[]): Promise<Record<string, string>> {
  const names: Record<string, string> = {};
  for (const [kind, sql] of [
    ['ad-campaign', 'SELECT id, name FROM ad_campaigns WHERE id IN'],
    ['ad-sponsor', 'SELECT id, name_en AS name FROM ad_sponsors WHERE id IN'],
  ] as const) {
    // At most 100, the history's own limit
    const ids = [...new Set(targets.filter((t) => t.kind === kind).map((t) => t.id))];
    if (!ids.length) continue;
    const { results = [] } = await d.prepare(`${sql} (${ids.map(() => '?').join(', ')})`).bind(...ids).all<{ id: string; name: string }>();
    for (const r of results) names[`${kind}:${r.id}`] = r.name;
  }
  return names;
}

app.get('/history', async (c) => {
  const limit = pageLimit(c.req.query('limit'), 25);
  const id = c.req.query('id');
  const kind = id?.startsWith('ads_') ? 'ad-sponsor' : 'ad-campaign';
  const rows = await readAudit(c.env.REPORTS_DB, id ? { kind, id, limit } : { ads: true, limit });
  // As on the Audit page: a video or channel without ads is that video or channel, which the reader names itself
  const entries = rows.map((e) => ({ ...e, target: describeKey(e.key).target }));
  return ok(c, { entries, names: await historyNames(db(c), entries.flatMap((e) => e.target ?? [])) });
});

export default app;
