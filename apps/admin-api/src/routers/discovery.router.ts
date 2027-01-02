/**
 * /api/discovery — videos admin › Discovery (wiki E07 "Discovery ranking").
 *
 *   GET    /                      pins, exclusions, home rail order, categories, the last ranking run,
 *                                 the main rails (mode, label, size) and recent runs; canManage
 *   POST   /pins                  { rail, kind, target, position, startsAt?, endsAt?, note? } pin a video or
 *                                 channel (target: id, link or @handle) at a position of a rail
 *   PATCH  /pins/:id              { position?, startsAt?, endsAt?, note? }
 *   DELETE /pins/:id              → { pin } (the removed pin, for Undo)
 *   POST   /exclusions            { kind, target, reason? } keep a video or channel off every rail
 *   DELETE /exclusions/:kind/:id
 *   PUT    /home-rails            { rails: [{ rail, enabled }] } the home page's rails, in order
 *   POST   /run                   rank now (the discovery.rank admin job)
 *   GET    /preview?rail=&scope=  a rail's first items with why each is there
 *   GET    /history               the latest changes (audit log, newest first)
 *   POST   /pins/:id/win          "Make this one win": the pin takes its slot from another pin on the same
 *                                 slot (the newest change wins a slot; this saves the pin again)
 *   GET    /pins/status           every live or scheduled pin's status as the site serves it (also in GET /)
 *
 * The featured video on Home and Explore (wiki AUN-FEED-RANKING §3, rollout phase 1; FR-D F1–F12):
 *   PUT    /featured/mode                 { surface, mode } Manual or Automatic
 *   POST   /featured/pins                 { surface, video, audience, language, priority, startsAt?, endsAt?, note? }
 *                                          (the first pin of a surface switches it to Manual, F1)
 *   PATCH  /featured/pins/:id             { audience?, language?, priority?, startsAt?, endsAt?, note? }
 *   DELETE /featured/pins/:id             soft delete, restorable for 30 days → { pin } (for Undo)
 *   POST   /featured/pins/:id/restore     Undo / restore a removed pin
 *   POST   /featured/pins/:id/win         "Make this one win": it outranks the surface's other live pins
 *   POST   /featured/never                { video, reason? } never feature automatically (F8)
 *   DELETE /featured/never/:videoId
 *   GET    /featured/preview?surface=     what guests and signed-in viewers see now, en and ar
 * A pinned video must be published: public, ready, released, not removed and not flagged NSFW.
 * Audited as content:discovery:featured:<surface> (pins, mode) and content:discovery:featured:never.
 *
 * The curation tables live in the search D1 (api-videos migration 0068); the ranking job reads them.
 * Every admin role reads; changes need discovery:manage. Each change is audited first (site_settings_log
 * content:discovery:<video|channel>:<id> for pins and exclusions, content:discovery:home for the
 * home order) and the audit row is dropped when the change fails. A pin or exclusion queues a ranking run so it shows within minutes; the home order needs
 * none (the home endpoint reads it, cached two minutes).
 */
import { Hono, type Context } from 'hono';
import { mutateFeaturedWithExposure } from '../lib/featured-exposure';
import { apiError } from '../lib/api-error';
import {
  FEATURED_AUDIENCES,
  FEATURED_KEEP_DAYS,
  FEATURED_LANGUAGES,
  FEATURED_MODES,
  FEATURED_PRIORITY_DEFAULT,
  FEATURED_PRIORITY_MAX,
  FEATURED_PRIORITY_MIN,
  FEATURED_SURFACES,
  isVideoPubliclyVisible,
  type FeaturedAdminState,
  type FeaturedAudience,
  type FeaturedLanguage,
  type FeaturedMode,
  type FeaturedNeverView,
  type FeaturedPinView,
  type FeaturedSurface,
  type PinStatusReport,
  DISCOVERY_HOME_RAILS,
  DISCOVERY_MAX_PIN_POSITION,
  DISCOVERY_NOTE_MAX,
  DISCOVERY_PIN_KINDS,
  isDiscoveryPinRail,
  type DiscoveryAdminState,
  type DiscoveryExclusionView,
  type DiscoveryHomeRail,
  type DiscoveryHomeRailView,
  type DiscoveryPinKind,
  type DiscoveryPinView,
  type SearchDb,
  type SearchStatement,
} from '@al-ummah/shared-types';
import { hasPermission } from '../lib/roles';
import { logger } from '../lib/logger';
import { auditKey, dropAudit, writeAudit } from '../lib/content/audit';
import { callVideos, VideosError, type VideosClientEnv } from '../lib/content/videosClient';
import { resolveNames } from '../lib/queue/names';
import type { AdminBindings, AuthContext } from '../base/types';
import { pageLimit } from '../middleware/page-limit';

type Env = { Bindings: AdminBindings & VideosClientEnv; Variables: { auth?: AuthContext } };
type C = Context<Env>;

export class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message?: string, readonly fields?: Record<string, string>) {
    super(message ?? code);
  }
}

const app = new Hono<Env>();
const actorOf = (c: C) => c.get('auth')?.userId ?? 'unknown';
const PREVIEW_SCOPE = /^(|lang:(ar|en)|only:(ar|en)|cat:[a-z0-9_-]{1,64})$/;
const PREVIEW_RAILS = ['trending:day', 'trending:week', 'trending:month', 'popular', 'new', 'featured', 'top'];

app.onError((error, c) => {
  if (error instanceof HttpError) {
    return apiError(c, error.status as 400, error.code, { error: error.message, ...(error.fields ? { fields: error.fields } : {}) });
  }
  if (error instanceof VideosError) {
    logger.warn('[Discovery] api-videos call failed', { path: c.req.path, status: error.status, code: error.code });
    return apiError(c, (error.status >= 500 ? 502 : error.status) as 400, error.code, { error: error.message });
  }
  logger.error('[Discovery] Request failed', { path: c.req.path, error: error instanceof Error ? error.message : String(error) });
  return apiError(c, 500, 'internal_error', { error: 'Internal error' });
});

function db(c: C): SearchDb {
  const bound = c.env.SEARCH_DB as unknown as SearchDb | undefined;
  if (!bound) throw new HttpError(503, 'not_configured', 'SEARCH_DB not bound');
  return bound;
}

function needManage(c: C) {
  if (!hasPermission(c.get('auth')?.roles, 'discovery:manage')) {
    logger.warn('[Discovery] Permission denied', { userId: actorOf(c), path: c.req.path });
    throw new HttpError(403, 'forbidden', 'The discovery:manage permission is required');
  }
}

/**
 * Pure: the id a pasted value names. Accepts an id, a watch/Shorts/live link (/video/<id>,
 * /shorts/<id>, /live/<id>, ?v=<id>), a channel link (/channel/<id>) or an @handle.
 */
export function parseTarget(kind: DiscoveryPinKind, input: unknown): { id: string } | { handle: string } | null {
  if (typeof input !== 'string') return null;
  const value = input.trim();
  if (!value || value.length > 500) return null;
  const handle = /(?:^|\/)@([A-Za-z0-9._-]{2,64})\/?$/.exec(value);
  if (handle) return kind === 'channel' ? { handle: handle[1]!.toLowerCase() } : null;
  let path = value;
  try {
    const url = new URL(value);
    const v = url.searchParams.get('v');
    if (v && kind === 'video') return /^[A-Za-z0-9_-]{1,128}$/.test(v) ? { id: v } : null;
    path = url.pathname;
  } catch {
    // Not a link: an id
  }
  const segment = kind === 'video' ? /\/(?:video|shorts|live|watch)\/([A-Za-z0-9_-]{1,128})/.exec(path) : /\/(?:channel|c)\/([A-Za-z0-9_-]{1,128})/.exec(path);
  if (segment) return { id: segment[1]! };
  return /^[A-Za-z0-9_-]{1,128}$/.test(value) ? { id: value } : null;
}

interface Named {
  title: string | null;
  titleLocalized: { en?: string; ar?: string } | null;
  thumbnailUrl: string | null;
}

/** Titles (videos) and names (channels) from the search index, in one query per kind. */
export async function namesOf(d: SearchDb, items: Array<{ kind: DiscoveryPinKind; id: string }>): Promise<Map<string, Named>> {
  const out = new Map<string, Named>();
  for (const kind of DISCOVERY_PIN_KINDS) {
    const ids = [...new Set(items.filter((i) => i.kind === kind).map((i) => i.id))];
    for (let i = 0; i < ids.length; i += 90) {
      const chunk = ids.slice(i, i + 90);
      const table = kind === 'video' ? 'search_videos' : 'search_channels';
      const titleField = kind === 'video' ? '$.title' : '$.name';
      const localizedField = kind === 'video' ? '$.titleLocalized' : '$.nameLocalized';
      const imageField = kind === 'video' ? '$.thumbnailUrl' : '$.avatarUrl';
      const { results = [] } = await d
        .prepare(
          `SELECT id, json_extract(payload, '${titleField}') AS title, json_extract(payload, '${localizedField}') AS localized, json_extract(payload, '${imageField}') AS image FROM ${table} WHERE id IN (${chunk.map(() => '?').join(',')})`,
        )
        .bind(...chunk)
        .all<{ id: string; title: string | null; localized: string | null; image: string | null }>();
      for (const r of results) {
        let localized: Named['titleLocalized'] = null;
        try {
          localized = r.localized ? (JSON.parse(r.localized) as Named['titleLocalized']) : null;
        } catch {
          localized = null;
        }
        out.set(`${kind}:${r.id}`, { title: r.title, titleLocalized: localized, thumbnailUrl: r.image });
      }
    }
  }
  return out;
}

/** The target's id once it is known to exist in the search index (public or not: an admin may pin ahead). */
export async function resolveTarget(d: SearchDb, kind: DiscoveryPinKind, input: unknown): Promise<string> {
  const parsed = parseTarget(kind, input);
  if (!parsed) throw new HttpError(400, 'invalid_target', 'Choose a video or channel', { target: 'invalid' });
  if ('handle' in parsed) {
    const row = await d
      .prepare("SELECT id FROM content_ownership WHERE kind = 'channel' AND lower(handle) = ? LIMIT 1")
      .bind(parsed.handle)
      .first<{ id: string }>();
    if (!row) throw new HttpError(404, 'target_not_found', 'No channel has that handle', { target: 'not_found' });
    return row.id;
  }
  const table = kind === 'video' ? 'search_videos' : 'search_channels';
  const row = await d.prepare(`SELECT id FROM ${table} WHERE id = ?`).bind(parsed.id).first<{ id: string }>();
  if (!row) throw new HttpError(404, 'target_not_found', kind === 'video' ? 'No video has that id' : 'No channel has that id', { target: 'not_found' });
  return row.id;
}

interface PinRow {
  id: string;
  rail: string;
  kind: DiscoveryPinKind;
  target_id: string;
  position: number;
  starts_at: number | null;
  ends_at: number | null;
  note: string | null;
  created_by: string;
  created_at: number;
  updated_by: string | null;
  updated_at: number;
}

const iso = (ms: number | null) => (ms === null || ms === undefined ? null : new Date(Number(ms)).toISOString());

function pinView(row: PinRow, names: Map<string, Named>, now: number): DiscoveryPinView {
  const named = names.get(`${row.kind}:${row.target_id}`);
  const state = row.ends_at !== null && Number(row.ends_at) <= now ? 'ended' : row.starts_at !== null && Number(row.starts_at) > now ? 'scheduled' : 'active';
  return {
    id: row.id,
    rail: row.rail as DiscoveryPinView['rail'],
    kind: row.kind,
    targetId: row.target_id,
    title: named?.title ?? null,
    titleLocalized: named?.titleLocalized ?? null,
    thumbnailUrl: named?.thumbnailUrl ?? null,
    position: Number(row.position),
    startsAt: iso(row.starts_at),
    endsAt: iso(row.ends_at),
    note: row.note,
    createdBy: row.created_by,
    createdAt: iso(row.created_at)!,
    updatedBy: row.updated_by,
    updatedAt: iso(row.updated_at)!,
    state,
  };
}

async function readPins(d: SearchDb): Promise<PinRow[]> {
  const { results = [] } = await d
    .prepare('SELECT id, rail, kind, target_id, position, starts_at, ends_at, note, created_by, created_at, updated_by, updated_at FROM discovery_pins ORDER BY rail, position, created_at')
    .all<PinRow>();
  return results;
}

async function readPin(d: SearchDb, id: string): Promise<PinRow | null> {
  return d
    .prepare('SELECT id, rail, kind, target_id, position, starts_at, ends_at, note, created_by, created_at, updated_by, updated_at FROM discovery_pins WHERE id = ?')
    .bind(id)
    .first<PinRow>();
}

/** Pure: the home rails in the admin's order; rails missing from the stored order follow, on. */
export function homeRailsView(stored: Array<{ rail: string; enabled: number }>): DiscoveryHomeRailView[] {
  const known = stored.filter((r) => (DISCOVERY_HOME_RAILS as readonly string[]).includes(r.rail));
  const seen = new Set(known.map((r) => r.rail));
  return [
    ...known.map((r) => ({ rail: r.rail as DiscoveryHomeRail, enabled: Number(r.enabled) === 1 })),
    ...DISCOVERY_HOME_RAILS.filter((r) => !seen.has(r)).map((rail) => ({ rail, enabled: true })),
  ];
}

async function readHomeRails(d: SearchDb): Promise<DiscoveryHomeRailView[]> {
  const { results = [] } = await d.prepare('SELECT rail, enabled FROM discovery_home_rails ORDER BY position, rail').all<{ rail: string; enabled: number }>();
  return homeRailsView(results);
}

/** Pure: a time field (ISO string, or null to clear); undefined when absent. */
function timeField(value: unknown, field: string): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms)) throw new HttpError(400, 'invalid_time', 'Not a date and time', { [field]: 'invalid' });
  return ms;
}

function positionField(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(n) || n < 1 || n > DISCOVERY_MAX_PIN_POSITION) {
    throw new HttpError(400, 'invalid_position', `Position is 1 to ${DISCOVERY_MAX_PIN_POSITION}`, { position: 'invalid' });
  }
  return n;
}

function noteField(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') throw new HttpError(400, 'invalid_note', 'Note must be text', { note: 'invalid' });
  const note = value.trim().replace(/\s+/g, ' ');
  if (note.length > DISCOVERY_NOTE_MAX) throw new HttpError(400, 'invalid_note', `Note is at most ${DISCOVERY_NOTE_MAX} characters`, { note: 'too_long' });
  return note || null;
}

/** Queues a ranking run so a change shows within minutes (best effort: the hourly run follows anyway). */
async function rankSoon(c: C): Promise<boolean> {
  try {
    await callVideos(c.env, '/rank', { method: 'POST', base: '/internal/discovery', json: { actorId: actorOf(c) }, actorId: actorOf(c) });
    return true;
  } catch (error) {
    logger.warn('[Discovery] Ranking run not queued after a change', { error: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

/**
 * The curation revision (api-videos job.ts CURATION_REVISION_KEY): a new value with every pin or
 * exclusion write, in the same batch, so a ranking run that is ranking right now sees the change
 * and ranks again (one key read, no scan of the curation tables).
 */
const CURATION_REVISION_KEY = 'discovery:curation-rev';
const bumpCuration = (d: SearchDb, now: number) =>
  d
    .prepare('INSERT INTO search_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
    .bind(CURATION_REVISION_KEY, crypto.randomUUID(), now);

export async function audited<T>(c: C, entry: Parameters<typeof writeAudit>[1], change: () => Promise<T>): Promise<T> {
  const auditId = await writeAudit(c.env.REPORTS_DB, entry);
  try {
    return await change();
  } catch (error) {
    await dropAudit(c.env.REPORTS_DB, auditId).catch(() => undefined);
    throw error;
  }
}

app.get('/', async (c) => {
  const d = db(c);
  const now = Date.now();
  const [pins, exclusionRows, homeRails, categoryRows, status, pinStatus] = await Promise.all([
    readPins(d),
    d
      .prepare('SELECT kind, target_id, reason, created_by, created_at FROM discovery_exclusions ORDER BY created_at DESC')
      .all<{ kind: DiscoveryPinKind; target_id: string; reason: string | null; created_by: string; created_at: number }>()
      .then((r) => r.results ?? []),
    readHomeRails(d),
    d
      .prepare('SELECT value, label_en, label_ar FROM video_categories WHERE retired = 0 ORDER BY position, value')
      .all<{ value: string; label_en: string; label_ar: string }>()
      .then((r) => r.results ?? [])
      .catch(() => []),
    callVideos<DiscoveryAdminState['status']>(c.env, '/status', { base: '/internal/discovery' }).catch((error) => {
      logger.warn('[Discovery] Ranking status unavailable', { error: error instanceof Error ? error.message : String(error) });
      return null;
    }),
    readPinStatus(c),
  ]);
  const names = await namesOf(d, [...pins.map((p) => ({ kind: p.kind, id: p.target_id })), ...exclusionRows.map((x) => ({ kind: x.kind, id: x.target_id }))]);
  const exclusions: DiscoveryExclusionView[] = exclusionRows.map((x) => {
    const named = names.get(`${x.kind}:${x.target_id}`);
    return { kind: x.kind, targetId: x.target_id, title: named?.title ?? null, titleLocalized: named?.titleLocalized ?? null, reason: x.reason, createdBy: x.created_by, createdAt: iso(x.created_at)! };
  });
  const featured = await readFeatured(c, d, now).catch((error) => {
    logger.warn('[Discovery] Featured state unavailable', { error: error instanceof Error ? error.message : String(error) });
    return null;
  });
  const body: DiscoveryAdminState = {
    featured,
    pins: pins.map((p) => pinView(p, names, now)),
    exclusions,
    homeRails,
    categories: categoryRows.map((r) => ({ value: r.value, label: { en: r.label_en, ar: r.label_ar } })),
    status,
    pinStatus,
    canManage: hasPermission(c.get('auth')?.roles, 'discovery:manage'),
  };
  return c.json({ success: true, result: body });
});

app.post('/pins', async (c) => {
  needManage(c);
  const d = db(c);
  const body = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  if (!isDiscoveryPinRail(body.rail)) throw new HttpError(400, 'invalid_rail', 'Choose where to pin', { rail: 'invalid' });
  const kind = body.kind as DiscoveryPinKind;
  if (!(DISCOVERY_PIN_KINDS as readonly string[]).includes(kind)) throw new HttpError(400, 'invalid_kind', 'Pin a video or a channel', { kind: 'invalid' });
  const position = positionField(body.position ?? 1);
  const startsAt = timeField(body.startsAt, 'startsAt') ?? null;
  const endsAt = timeField(body.endsAt, 'endsAt') ?? null;
  if (startsAt !== null && endsAt !== null && endsAt <= startsAt) throw new HttpError(400, 'invalid_window', 'The end is before the start', { endsAt: 'before_start' });
  const note = noteField(body.note) ?? null;
  const targetId = await resolveTarget(d, kind, body.target);
  const exists = await d.prepare('SELECT id FROM discovery_pins WHERE rail = ? AND kind = ? AND target_id = ?').bind(body.rail, kind, targetId).first<{ id: string }>();
  if (exists) throw new HttpError(409, 'already_pinned', 'Already pinned there', { target: 'already_pinned' });
  const id = crypto.randomUUID();
  const now = Date.now();
  const actor = actorOf(c);
  const details = { rail: body.rail, position, startsAt: iso(startsAt), endsAt: iso(endsAt), note };
  await audited(c, { kind: 'discovery', id: `${kind}:${targetId}`, action: 'discovery.pin', actorId: actor, details }, () =>
    d.batch([
      d
        .prepare('INSERT INTO discovery_pins (id, rail, kind, target_id, position, starts_at, ends_at, note, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(id, body.rail, kind, targetId, position, startsAt, endsAt, note, actor, now, actor, now),
      // Creating a replacement invalidates the removed row's Undo, even if the replacement is later deleted.
      d.prepare(`DELETE FROM search_meta WHERE key GLOB ? AND json_extract(value, '$.rail') = ?
        AND json_extract(value, '$.kind') = ? AND json_extract(value, '$.target_id') = ?`)
        .bind(receiptPrefix + '*', body.rail, kind, targetId),
      bumpCuration(d, now),
    ]),
  );
  const ranking = await rankSoon(c);
  const row = (await readPin(d, id))!;
  return c.json({ success: true, result: { pin: pinView(row, await namesOf(d, [{ kind, id: targetId }]), now), ranking } }, 201);
});

app.patch('/pins/:id', async (c) => {
  needManage(c);
  const d = db(c);
  const row = await readPin(d, c.req.param('id'));
  if (!row) throw new HttpError(404, 'not_found', 'That pin is gone');
  const body = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const position = body.position === undefined ? Number(row.position) : positionField(body.position);
  const startsAt = timeField(body.startsAt, 'startsAt');
  const endsAt = timeField(body.endsAt, 'endsAt');
  const note = noteField(body.note);
  const next = {
    position,
    starts_at: startsAt === undefined ? row.starts_at : startsAt,
    ends_at: endsAt === undefined ? row.ends_at : endsAt,
    note: note === undefined ? row.note : note,
  };
  if (next.starts_at !== null && next.ends_at !== null && Number(next.ends_at) <= Number(next.starts_at)) {
    throw new HttpError(400, 'invalid_window', 'The end is before the start', { endsAt: 'before_start' });
  }
  const changed = next.position !== Number(row.position) || next.starts_at !== row.starts_at || next.ends_at !== row.ends_at || next.note !== row.note;
  const now = Date.now();
  if (changed) {
    const actor = actorOf(c);
    await audited(
      c,
      {
        kind: 'discovery',
        id: `${row.kind}:${row.target_id}`,
        action: 'discovery.pin-edit',
        actorId: actor,
        details: { rail: row.rail, position: next.position, startsAt: iso(next.starts_at), endsAt: iso(next.ends_at), note: next.note },
        previous: { position: Number(row.position), startsAt: iso(row.starts_at), endsAt: iso(row.ends_at), note: row.note },
      },
      () =>
        d.batch([
          d
            .prepare('UPDATE discovery_pins SET position = ?, starts_at = ?, ends_at = ?, note = ?, updated_by = ?, updated_at = ? WHERE id = ?')
            .bind(next.position, next.starts_at, next.ends_at, next.note, actor, now, row.id),
          bumpCuration(d, now),
        ]),
    );
    await rankSoon(c);
  }
  const updated = (await readPin(d, row.id))!;
  return c.json({ success: true, result: { pin: pinView(updated, await namesOf(d, [{ kind: row.kind, id: row.target_id }]), now), changed } });
});

// An undo receipt captures the row within the same D1 transaction as deletion.
const slotColumns = ['id', 'rail', 'kind', 'target_id', 'position', 'starts_at', 'ends_at', 'note', 'created_by', 'created_at', 'updated_by', 'updated_at'];
const receiptPrefix = 'discovery:pin-undo:';
const undoLifetime = 60 * 60 * 1000;

app.delete('/pins/:id', async (c) => {
  needManage(c);
  const d = db(c);
  const row = await readPin(d, c.req.param('id'));
  if (!row) throw new HttpError(404, 'not_found', 'That pin is gone');
  const now = Date.now();
  const receipt = crypto.randomUUID();
  const key = receiptPrefix + receipt;
  const snapshot = slotColumns.map(col => `'${col}', ${col}`).join(', ');
  const deleted = await audited(c, { kind: 'discovery', id: `${row.kind}:${row.target_id}`, action: 'discovery.unpin', actorId: actorOf(c), previous: { rail: row.rail, position: row.position, note: row.note, startsAt: iso(row.starts_at), endsAt: iso(row.ends_at) } }, async () => {
    const result = await d.batch([
      d.prepare('DELETE FROM search_meta WHERE key GLOB ? AND updated_at < ?').bind(receiptPrefix + '*', now - undoLifetime),
      d.prepare(`INSERT INTO search_meta (key, value, updated_at) SELECT ?, json_object(${snapshot}), ? FROM discovery_pins WHERE id = ?`).bind(key, now, row.id),
      d.prepare('DELETE FROM discovery_pins WHERE id = ? RETURNING *').bind(row.id),
      bumpCuration(d, now),
    ]);
    const pin = (result[2] as { results: PinRow[] }).results[0];
    if (!pin) throw new HttpError(409, 'conflict', 'The pin has changed');
    return pin;
  });
  await rankSoon(c);
  return c.json({ success: true, result: { pin: pinView(deleted, await namesOf(d, [{ kind: row.kind, id: row.target_id }]), now), receipt } });
});

app.post('/pins/:id/restore', async (c) => {
  needManage(c);
  const d = db(c);
  const body = await c.req.json<{ receipt?: string }>().catch(() => null);
  const key = receiptPrefix + (body?.receipt ?? '');
  const now = Date.now();
  const id = c.req.param('id');
  const columns = slotColumns.join(', ');
  const values = slotColumns.map(col => `json_extract(value, '$.${col}')`).join(', ');
  const pin = await audited(c, { kind: 'discovery', id, action: 'discovery.pin-restore', actorId: actorOf(c) }, async () => {
    const result = await d.batch([
      d.prepare(`INSERT INTO discovery_pins (${columns}) SELECT ${values} FROM search_meta
        WHERE key = ? AND updated_at >= ? AND json_extract(value, '$.id') = ?
        ON CONFLICT DO NOTHING RETURNING *`).bind(key, now - undoLifetime, id),
      d.prepare('DELETE FROM search_meta WHERE key = ? AND changes() = 1').bind(key),
      bumpCuration(d, now),
    ]);
    const restored = (result[0] as { results: PinRow[] }).results[0];
    if (!restored) throw new HttpError(409, 'conflict', 'This removal can no longer be undone');
    return restored;
  });
  await rankSoon(c);
  return c.json({ success: true, result: { pin: pinView(pin, await namesOf(d, [{ kind: pin.kind, id: pin.target_id }]), now) } });
});

/** Each pin's status from api-videos (the site's own code); null when it could not be read (the page says so). */
async function readPinStatus(c: C): Promise<PinStatusReport | null> {
  return callVideos<PinStatusReport>(c.env, '/pins/status', { base: '/internal/discovery' }).catch((error) => {
    logger.warn('[Discovery] Pin status unavailable', { error: error instanceof Error ? error.message : String(error) });
    return null;
  });
}

app.get('/pins/status', async (c) => {
  const status = await readPinStatus(c);
  if (!status) throw new HttpError(502, 'status_unavailable', 'Pin status could not be read');
  return c.json({ success: true, result: status });
});

app.post('/pins/:id/win', async (c) => {
  needManage(c);
  const d = db(c);
  const row = await readPin(d, c.req.param('id'));
  if (!row) throw new HttpError(404, 'not_found', 'That pin is gone');
  const now = Date.now();
  const actor = actorOf(c);
  // The newest change takes a slot (api-videos loadPins): saving the pin again makes it the newest
  await audited(c, { kind: 'discovery', id: `${row.kind}:${row.target_id}`, action: 'discovery.pin-win', actorId: actor, details: { rail: row.rail, position: Number(row.position) } }, () =>
    d.batch([d.prepare('UPDATE discovery_pins SET updated_by = ?, updated_at = MAX(?, COALESCE((SELECT MAX(updated_at) + 1 FROM discovery_pins WHERE rail IN (?, ?) AND position = ? AND id <> ?), ?)) WHERE id = ?')
      .bind(actor, now, row.rail, row.rail === 'explore' ? 'trending' : row.rail === 'trending' ? 'explore' : row.rail, row.position, row.id, now, row.id), bumpCuration(d, now)]),
  );
  const ranking = await rankSoon(c);
  const updated = (await readPin(d, row.id))!;
  return c.json({ success: true, result: { pin: pinView(updated, await namesOf(d, [{ kind: row.kind, id: row.target_id }]), now), ranking } });
});

app.post('/exclusions', async (c) => {
  needManage(c);
  const d = db(c);
  const body = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const kind = body.kind as DiscoveryPinKind;
  if (!(DISCOVERY_PIN_KINDS as readonly string[]).includes(kind)) throw new HttpError(400, 'invalid_kind', 'Exclude a video or a channel', { kind: 'invalid' });
  const reason = noteField(body.reason) ?? null;
  const targetId = await resolveTarget(d, kind, body.target);
  const exists = await d.prepare('SELECT 1 AS x FROM discovery_exclusions WHERE kind = ? AND target_id = ?').bind(kind, targetId).first();
  if (exists) throw new HttpError(409, 'already_excluded', 'Already kept off the lists', { target: 'already_excluded' });
  const now = Date.now();
  const actor = actorOf(c);
  await audited(c, { kind: 'discovery', id: `${kind}:${targetId}`, action: 'discovery.exclude', actorId: actor, details: { reason } }, () =>
    d.batch([d.prepare('INSERT INTO discovery_exclusions (kind, target_id, reason, created_by, created_at) VALUES (?, ?, ?, ?, ?)').bind(kind, targetId, reason, actor, now), bumpCuration(d, now)]),
  );
  const ranking = await rankSoon(c);
  const named = (await namesOf(d, [{ kind, id: targetId }])).get(`${kind}:${targetId}`);
  const exclusion: DiscoveryExclusionView = { kind, targetId, title: named?.title ?? null, titleLocalized: named?.titleLocalized ?? null, reason, createdBy: actor, createdAt: iso(now)! };
  return c.json({ success: true, result: { exclusion, ranking } }, 201);
});

app.delete('/exclusions/:kind/:id', async (c) => {
  needManage(c);
  const d = db(c);
  const kind = c.req.param('kind') as DiscoveryPinKind;
  const targetId = c.req.param('id');
  if (!(DISCOVERY_PIN_KINDS as readonly string[]).includes(kind)) throw new HttpError(400, 'invalid_kind', 'Unknown kind');
  const row = await d
    .prepare('SELECT reason FROM discovery_exclusions WHERE kind = ? AND target_id = ?')
    .bind(kind, targetId)
    .first<{ reason: string | null }>();
  if (!row) throw new HttpError(404, 'not_found', 'Not kept off the lists');
  await audited(c, { kind: 'discovery', id: `${kind}:${targetId}`, action: 'discovery.include', actorId: actorOf(c), previous: { reason: row.reason } }, () =>
    d.batch([d.prepare('DELETE FROM discovery_exclusions WHERE kind = ? AND target_id = ?').bind(kind, targetId), bumpCuration(d, Date.now())]),
  );
  await rankSoon(c);
  return c.json({ success: true, result: { kind, targetId, reason: row.reason } });
});

app.put('/home-rails', async (c) => {
  needManage(c);
  const d = db(c);
  const body = ((await c.req.json().catch(() => null)) ?? {}) as { rails?: unknown };
  const rails = Array.isArray(body.rails) ? body.rails : null;
  const valid =
    rails &&
    rails.length === DISCOVERY_HOME_RAILS.length &&
    new Set(rails.map((r) => (r as { rail?: unknown })?.rail)).size === DISCOVERY_HOME_RAILS.length &&
    rails.every((r) => (DISCOVERY_HOME_RAILS as readonly string[]).includes((r as { rail?: unknown })?.rail as string) && typeof (r as { enabled?: unknown }).enabled === 'boolean');
  if (!valid) throw new HttpError(400, 'invalid_rails', 'Every home rail, once each, with on or off');
  const next = (rails as DiscoveryHomeRailView[]).map((r) => ({ rail: r.rail, enabled: r.enabled }));
  if (!next.some((r) => r.enabled)) throw new HttpError(400, 'none_enabled', 'Keep at least one rail on the home page', { rails: 'none_enabled' });
  const before = await readHomeRails(d);
  const changed = JSON.stringify(before) !== JSON.stringify(next);
  if (changed) {
    const actor = actorOf(c);
    const now = Date.now();
    await audited(c, { kind: 'discovery', id: 'home', action: 'discovery.home-rails', actorId: actor, details: { rails: next }, previous: { rails: before } }, () =>
      d.batch(
        next.map((r, i) =>
          d
            .prepare('INSERT INTO discovery_home_rails (rail, position, enabled, updated_by, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (rail) DO UPDATE SET position = excluded.position, enabled = excluded.enabled, updated_by = excluded.updated_by, updated_at = excluded.updated_at')
            .bind(r.rail, (i + 1) * 10, r.enabled ? 1 : 0, actor, now),
        ),
      ),
    );
  }
  return c.json({ success: true, result: { homeRails: await readHomeRails(d), changed } });
});

app.post('/run', async (c) => {
  needManage(c);
  const result = await callVideos<{ job: unknown; existing: boolean }>(c.env, '/rank', { method: 'POST', base: '/internal/discovery', json: { actorId: actorOf(c) }, actorId: actorOf(c) });
  return c.json({ success: true, result }, 202);
});

app.get('/preview', async (c) => {
  const rail = c.req.query('rail') ?? '';
  const scope = c.req.query('scope') ?? '';
  if (!PREVIEW_RAILS.includes(rail) || !PREVIEW_SCOPE.test(scope)) throw new HttpError(400, 'invalid_rail', 'Unknown rail');
  const limit = pageLimit(c.req.query('limit'), 24);
  const result = await callVideos<unknown>(c.env, '/preview', { base: '/internal/discovery', query: { rail, scope, limit } });
  return c.json({ success: true, result });
});

/** The video a featured change is about (details for adds and edits, previous for removals). */
function featuredVideoOf(row: { old_value: string | null; new_value: string }): string {
  try {
    const next = JSON.parse(row.new_value) as { details?: { videoId?: string } };
    if (next.details?.videoId) return next.details.videoId;
    const prev = row.old_value ? (JSON.parse(row.old_value) as { videoId?: string }) : null;
    return prev?.videoId ?? '';
  } catch {
    return '';
  }
}

app.get('/history', async (c) => {
  const limit = pageLimit(c.req.query('limit'), 20);
  const prefix = auditKey('discovery', '');
  const { results = [] } = await c.env.REPORTS_DB
    .prepare('SELECT id, key, old_value, new_value, actor_id, created_at FROM site_settings_log WHERE key >= ? AND key < ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
    .bind(prefix, `${prefix.slice(0, -1)};`, limit)
    .all<{ id: string; key: string; old_value: string | null; new_value: string; actor_id: string; created_at: string }>();
  // Keys: content:discovery:<video|channel>:<id>, content:discovery:home
  const parsed = results.map((r) => {
    const rest = r.key.slice(prefix.length);
    const sep = rest.indexOf(':');
    return sep < 0 ? { row: r, kind: rest, id: '' } : { row: r, kind: rest.slice(0, sep), id: rest.slice(sep + 1) };
  });
  const [actors, titles] = await Promise.all([
    resolveNames(c.env.SEARCH_DB as never, { profiles: results.map((r) => r.actor_id) }),
    namesOf(db(c), [
      ...parsed.filter((p) => p.kind === 'video' || p.kind === 'channel').map((p) => ({ kind: p.kind as DiscoveryPinKind, id: p.id })),
      ...parsed.filter((p) => p.kind === 'featured').map((p) => ({ kind: 'video' as const, id: featuredVideoOf(p.row) })).filter((x) => x.id),
    ]),
  ]);
  const entries = parsed.map(({ row, kind, id }) => {
    const change = JSON.parse(row.new_value) as { action: string; details?: Record<string, unknown> };
    return {
      id: row.id,
      action: change.action,
      kind,
      targetId: id,
      title: (kind === 'featured' ? titles.get(`video:${featuredVideoOf(row)}`)?.title : titles.get(`${kind}:${id}`)?.title) ?? null,
      details: change.details ?? null,
      previous: row.old_value ? JSON.parse(row.old_value) : null,
      actorId: row.actor_id,
      actorName: actors.profiles.get(row.actor_id) ?? null,
      createdAt: row.created_at,
    };
  });
  return c.json({ success: true, result: { entries } });
});

// ── The featured video (AUN-FEED-RANKING §3) ────────────────────────────────────────────────────

interface FeaturedPinRow {
  id: string;
  surface: FeaturedSurface;
  video_id: string;
  audience: FeaturedAudience;
  language: FeaturedLanguage;
  priority: number;
  starts_at: number | null;
  ends_at: number | null;
  note: string | null;
  created_by: string;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

const FEATURED_PIN_COLUMNS = 'id, surface, video_id, audience, language, priority, starts_at, ends_at, note, created_by, created_at, updated_at, deleted_at';
const DAY_MS = 24 * 60 * 60 * 1000;

const isSurface = (v: unknown): v is FeaturedSurface => (FEATURED_SURFACES as readonly string[]).includes(v as string);

type StoredVideo = Record<string, unknown> & {
  id: string;
  channelName?: string;
  title?: string;
  titleLocalized?: { en?: string; ar?: string } | null;
  thumbnailUrl?: string | null;
};

/** The stored video, published or not; null when it is gone or unreadable. */
async function storedVideo(c: C, id: string): Promise<StoredVideo | null> {
  try {
    const object = await c.env.videos.get(id);
    return object ? await object.json<StoredVideo>() : null;
  } catch {
    return null;
  }
}

/** The video when it is published (public, ready, released, not removed); null otherwise. */
async function publishedVideo(c: C, id: string): Promise<StoredVideo | null> {
  const video = await storedVideo(c, id);
  return video && isVideoPubliclyVisible(video as never) ? video : null;
}

function changeFeaturedPins(c: C, d: SearchDb, row: FeaturedPinRow, now: number, writes: SearchStatement[]) {
  return mutateFeaturedWithExposure(d, row.surface, now, row.video_id, async id => {
    const object = await c.env.videos.get(id);
    if (!object) return null;
    const video = await object.json<StoredVideo>();
    if (!isVideoPubliclyVisible(video as never)) return null;
    return typeof video.channelId === 'string' ? video.channelId : '';
  }, writes);
}

/** Pure: Live · Scheduled · Expired · Unavailable (§4.1). */
export function featuredPinState(row: Pick<FeaturedPinRow, 'starts_at' | 'ends_at'>, available: boolean, now: number): FeaturedPinView['state'] {
  if (row.ends_at !== null && Number(row.ends_at) <= now) return 'expired';
  if (!available) return 'unavailable';
  if (row.starts_at !== null && Number(row.starts_at) > now) return 'scheduled';
  return 'live';
}

async function featuredPinViews(c: C, d: SearchDb, rows: FeaturedPinRow[], now: number): Promise<FeaturedPinView[]> {
  const names = await namesOf(d, rows.map((r) => ({ kind: 'video' as const, id: r.video_id })));
  // The stored copy says whether it is still published, and names a video the index dropped (made private)
  const stored = new Map(await Promise.all([...new Set(rows.map((r) => r.video_id))].map(async (id) => [id, await storedVideo(c, id)] as const)));
  return rows.map((r) => {
    const named = names.get(`video:${r.video_id}`);
    const video = stored.get(r.video_id) ?? null;
    const available = !!video && isVideoPubliclyVisible(video as never);
    return {
      id: r.id,
      surface: r.surface,
      videoId: r.video_id,
      title: named?.title ?? (typeof video?.title === 'string' ? video.title : null),
      titleLocalized: named?.titleLocalized ?? video?.titleLocalized ?? null,
      thumbnailUrl: named?.thumbnailUrl ?? video?.thumbnailUrl ?? null,
      audience: r.audience,
      language: r.language,
      priority: Number(r.priority),
      startsAt: iso(r.starts_at),
      endsAt: iso(r.ends_at),
      note: r.note,
      createdBy: r.created_by,
      createdAt: iso(r.created_at)!,
      updatedAt: iso(r.updated_at)!,
      state: featuredPinState(r, available, now),
    };
  });
}

async function readFeatured(c: C, d: SearchDb, now: number): Promise<FeaturedAdminState> {
  const keepSince = now - FEATURED_KEEP_DAYS * DAY_MS;
  const [modes, pins, never] = await Promise.all([
    d.prepare('SELECT surface, mode FROM featured_settings').all<{ surface: FeaturedSurface; mode: FeaturedMode }>(),
    d
      .prepare(`SELECT ${FEATURED_PIN_COLUMNS} FROM featured_pins WHERE deleted_at IS NULL AND (ends_at IS NULL OR ends_at > ?) ORDER BY surface, priority DESC, created_at DESC`)
      .bind(keepSince)
      .all<FeaturedPinRow>(),
    d.prepare('SELECT video_id, reason, created_by, created_at FROM featured_never ORDER BY created_at DESC').all<{ video_id: string; reason: string | null; created_by: string; created_at: number }>(),
  ]);
  const state: FeaturedAdminState = { modes: { home: 'automatic', explore: 'automatic' }, pins: [], never: [] };
  for (const m of modes.results ?? []) if (isSurface(m.surface) && (FEATURED_MODES as readonly string[]).includes(m.mode)) state.modes[m.surface] = m.mode;
  state.pins = await featuredPinViews(c, d, pins.results ?? [], now);
  const neverRows = never.results ?? [];
  const names = await namesOf(d, neverRows.map((r) => ({ kind: 'video' as const, id: r.video_id })));
  state.never = neverRows.map((r): FeaturedNeverView => {
    const named = names.get(`video:${r.video_id}`);
    return { videoId: r.video_id, title: named?.title ?? null, titleLocalized: named?.titleLocalized ?? null, thumbnailUrl: named?.thumbnailUrl ?? null, reason: r.reason, createdBy: r.created_by, createdAt: iso(r.created_at)! };
  });
  return state;
}

async function readFeaturedPin(d: SearchDb, id: string): Promise<FeaturedPinRow | null> {
  return d.prepare(`SELECT ${FEATURED_PIN_COLUMNS} FROM featured_pins WHERE id = ?`).bind(id).first<FeaturedPinRow>();
}

function priorityField(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(n) || n < FEATURED_PRIORITY_MIN || n > FEATURED_PRIORITY_MAX) {
    throw new HttpError(400, 'invalid_priority', `Priority is ${FEATURED_PRIORITY_MIN} to ${FEATURED_PRIORITY_MAX}`, { priority: 'invalid' });
  }
  return n;
}

function audienceField(value: unknown): FeaturedAudience {
  if (!(FEATURED_AUDIENCES as readonly string[]).includes(value as string)) throw new HttpError(400, 'invalid_audience', 'Choose who sees it', { audience: 'invalid' });
  return value as FeaturedAudience;
}

function languageField(value: unknown): FeaturedLanguage {
  if (!(FEATURED_LANGUAGES as readonly string[]).includes(value as string)) throw new HttpError(400, 'invalid_language', 'Choose a language', { language: 'invalid' });
  return value as FeaturedLanguage;
}

/** The pinned video's id once it is known to be published and not flagged NSFW (§3.3). */
async function publishedTarget(c: C, d: SearchDb, input: unknown): Promise<string> {
  const id = await resolveTarget(d, 'video', input);
  if (!(await publishedVideo(c, id))) throw new HttpError(400, 'not_published', 'Only a published video can be featured', { video: 'not_published' });
  const nsfw = await c.env.REPORTS_DB
    .prepare("SELECT 1 AS x FROM content_reviews WHERE subject_type = 'video' AND subject_id = ? AND nsfw = 1 LIMIT 1")
    .bind(id)
    .first()
    .catch(() => null);
  if (nsfw) throw new HttpError(400, 'not_published', 'A video flagged as not safe cannot be featured', { video: 'flagged' });
  return id;
}

const featuredAudit = (surface: FeaturedSurface | 'never') => `featured:${surface}`;

app.put('/featured/mode', async (c) => {
  needManage(c);
  const d = db(c);
  const body = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  if (!isSurface(body.surface)) throw new HttpError(400, 'invalid_surface', 'Home or Explore');
  if (!(FEATURED_MODES as readonly string[]).includes(body.mode as string)) throw new HttpError(400, 'invalid_mode', 'Manual or Automatic');
  const surface = body.surface;
  const mode = body.mode as FeaturedMode;
  const before = await d.prepare('SELECT mode FROM featured_settings WHERE surface = ?').bind(surface).first<{ mode: FeaturedMode }>();
  const previous = before?.mode ?? 'automatic';
  if (previous !== mode) {
    const actor = actorOf(c);
    await audited(c, { kind: 'discovery', id: featuredAudit(surface), action: 'discovery.featured-mode', actorId: actor, details: { surface, mode }, previous: { mode: previous } }, () =>
      d
        .prepare('INSERT INTO featured_settings (surface, mode, updated_by, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (surface) DO UPDATE SET mode = excluded.mode, updated_by = excluded.updated_by, updated_at = excluded.updated_at')
        .bind(surface, mode, actor, Date.now())
        .run(),
    );
  }
  return c.json({ success: true, result: { surface, mode, changed: previous !== mode } });
});

app.post('/featured/pins', async (c) => {
  needManage(c);
  const d = db(c);
  const body = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  if (!isSurface(body.surface)) throw new HttpError(400, 'invalid_surface', 'Home or Explore', { surface: 'invalid' });
  const surface = body.surface;
  const audience = audienceField(body.audience ?? 'everyone');
  const language = languageField(body.language ?? 'any');
  const priority = priorityField(body.priority ?? FEATURED_PRIORITY_DEFAULT);
  const startsAt = timeField(body.startsAt, 'startsAt') ?? null;
  const endsAt = timeField(body.endsAt, 'endsAt') ?? null;
  if (startsAt !== null && endsAt !== null && endsAt <= startsAt) throw new HttpError(400, 'invalid_window', 'The end is before the start', { endsAt: 'before_start' });
  const note = noteField(body.note) ?? null;
  const videoId = await publishedTarget(c, d, body.video);
  const now = Date.now();
  const actor = actorOf(c);
  const id = crypto.randomUUID();
  // F1: Automatic until the first pin; adding a pin to a surface with none switches it to Manual
  const [setting, others] = await Promise.all([
    d.prepare('SELECT mode FROM featured_settings WHERE surface = ?').bind(surface).first<{ mode: FeaturedMode }>(),
    d.prepare('SELECT COUNT(*) AS n FROM featured_pins WHERE surface = ? AND deleted_at IS NULL AND (ends_at IS NULL OR ends_at > ?)').bind(surface, now).first<{ n: number }>(),
  ]);
  const switchToManual = (setting?.mode ?? 'automatic') === 'automatic' && Number(others?.n ?? 0) === 0;
  const details = { surface, videoId, audience, language, priority, startsAt: iso(startsAt), endsAt: iso(endsAt), note, ...(switchToManual ? { mode: 'manual' } : {}) };
  await audited(c, { kind: 'discovery', id: featuredAudit(surface), action: 'discovery.featured-pin', actorId: actor, details }, () =>
    d.batch([
      d
        .prepare('INSERT INTO featured_pins (id, surface, video_id, audience, language, priority, starts_at, ends_at, note, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(id, surface, videoId, audience, language, priority, startsAt, endsAt, note, actor, now, actor, now),
      ...(switchToManual
        ? [
            d
              .prepare("INSERT INTO featured_settings (surface, mode, updated_by, updated_at) VALUES (?, 'manual', ?, ?) ON CONFLICT (surface) DO UPDATE SET mode = 'manual', updated_by = excluded.updated_by, updated_at = excluded.updated_at")
              .bind(surface, actor, now),
          ]
        : []),
    ]),
  );
  const [pin] = await featuredPinViews(c, d, [(await readFeaturedPin(d, id))!], now);
  return c.json({ success: true, result: { pin, mode: switchToManual ? 'manual' : (setting?.mode ?? 'automatic') } }, 201);
});

app.patch('/featured/pins/:id', async (c) => {
  needManage(c);
  const d = db(c);
  const row = await readFeaturedPin(d, c.req.param('id'));
  if (!row || row.deleted_at !== null) throw new HttpError(404, 'not_found', 'That pin is gone');
  const body = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const startsAt = timeField(body.startsAt, 'startsAt');
  const endsAt = timeField(body.endsAt, 'endsAt');
  const note = noteField(body.note);
  const next = {
    audience: body.audience === undefined ? row.audience : audienceField(body.audience),
    language: body.language === undefined ? row.language : languageField(body.language),
    priority: body.priority === undefined ? Number(row.priority) : priorityField(body.priority),
    starts_at: startsAt === undefined ? row.starts_at : startsAt,
    ends_at: endsAt === undefined ? row.ends_at : endsAt,
    note: note === undefined ? row.note : note,
  };
  if (next.starts_at !== null && next.ends_at !== null && Number(next.ends_at) <= Number(next.starts_at)) {
    throw new HttpError(400, 'invalid_window', 'The end is before the start', { endsAt: 'before_start' });
  }
  const changed =
    next.audience !== row.audience || next.language !== row.language || next.priority !== Number(row.priority) || next.starts_at !== row.starts_at || next.ends_at !== row.ends_at || next.note !== row.note;
  const now = Date.now();
  if (changed) {
    const actor = actorOf(c);
    await audited(
      c,
      {
        kind: 'discovery',
        id: featuredAudit(row.surface),
        action: 'discovery.featured-pin-edit',
        actorId: actor,
        details: { surface: row.surface, videoId: row.video_id, audience: next.audience, language: next.language, priority: next.priority, startsAt: iso(next.starts_at), endsAt: iso(next.ends_at), note: next.note },
        previous: { audience: row.audience, language: row.language, priority: Number(row.priority), startsAt: iso(row.starts_at), endsAt: iso(row.ends_at), note: row.note },
      },
      () => changeFeaturedPins(c, d, row, now, [
        d.prepare('UPDATE featured_pins SET audience = ?, language = ?, priority = ?, starts_at = ?, ends_at = ?, note = ?, updated_by = ?, updated_at = ? WHERE id = ?')
          .bind(next.audience, next.language, next.priority, next.starts_at, next.ends_at, next.note, actor, now, row.id),
      ]),
    );
  }
  const [pin] = await featuredPinViews(c, d, [(await readFeaturedPin(d, row.id))!], now);
  return c.json({ success: true, result: { pin, changed } });
});

app.delete('/featured/pins/:id', async (c) => {
  needManage(c);
  const d = db(c);
  const row = await readFeaturedPin(d, c.req.param('id'));
  if (!row || row.deleted_at !== null) throw new HttpError(404, 'not_found', 'That pin is gone');
  const now = Date.now();
  const actor = actorOf(c);
  const [pin] = await featuredPinViews(c, d, [row], now);
  await audited(c, { kind: 'discovery', id: featuredAudit(row.surface), action: 'discovery.featured-unpin', actorId: actor, previous: { surface: row.surface, videoId: row.video_id, priority: Number(row.priority) } }, () =>
    changeFeaturedPins(c, d, row, now, [
      d.prepare('UPDATE featured_pins SET deleted_at = ?, deleted_by = ? WHERE id = ?').bind(now, actor, row.id),
    ]),
  );
  return c.json({ success: true, result: { pin } });
});

app.post('/featured/pins/:id/restore', async (c) => {
  needManage(c);
  const d = db(c);
  const row = await readFeaturedPin(d, c.req.param('id'));
  if (!row) throw new HttpError(404, 'not_found', 'That pin is gone');
  const now = Date.now();
  if (row.deleted_at !== null) {
    await audited(c, { kind: 'discovery', id: featuredAudit(row.surface), action: 'discovery.featured-restore', actorId: actorOf(c), details: { surface: row.surface, videoId: row.video_id } }, () =>
      changeFeaturedPins(c, d, row, now, [
        d.prepare('UPDATE featured_pins SET deleted_at = NULL, deleted_by = NULL, updated_at = ? WHERE id = ?').bind(now, row.id),
      ]),
    );
  }
  const [pin] = await featuredPinViews(c, d, [(await readFeaturedPin(d, row.id))!], now);
  return c.json({ success: true, result: { pin } });
});

app.post('/featured/pins/:id/win', async (c) => {
  needManage(c);
  const d = db(c);
  const row = await readFeaturedPin(d, c.req.param('id'));
  if (!row || row.deleted_at !== null) throw new HttpError(404, 'not_found', 'That pin is gone');
  const now = Date.now();
  const actor = actorOf(c);
  // Compute the winning priority within the write batch so concurrent choices serialize.
  // At the ceiling, move the other top-priority pins down one place in the same transaction.
  const contenders = 'surface = ? AND id <> ? AND deleted_at IS NULL AND (ends_at IS NULL OR ends_at > ?)';
  await audited(
    c,
    { kind: 'discovery', id: featuredAudit(row.surface), action: 'discovery.featured-pin-win', actorId: actor, details: { surface: row.surface, videoId: row.video_id }, previous: { priority: Number(row.priority) } },
    () => changeFeaturedPins(c, d, row, now, [
      d.prepare(`UPDATE featured_pins SET priority = MIN(?, MAX(priority, COALESCE((SELECT MAX(priority) + 1 FROM featured_pins WHERE ${contenders}), priority))), updated_by = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`)
        .bind(FEATURED_PRIORITY_MAX, row.surface, row.id, now, actor, now, row.id),
      d.prepare(`UPDATE featured_pins SET priority = ? WHERE ${contenders} AND priority = ? AND EXISTS (SELECT 1 FROM featured_pins WHERE id = ? AND priority = ? AND deleted_at IS NULL)`)
        .bind(FEATURED_PRIORITY_MAX - 1, row.surface, row.id, now, FEATURED_PRIORITY_MAX, row.id, FEATURED_PRIORITY_MAX),
    ]),
  );
  const [pin] = await featuredPinViews(c, d, [(await readFeaturedPin(d, row.id))!], now);
  return c.json({ success: true, result: { pin } });
});

app.post('/featured/never', async (c) => {
  needManage(c);
  const d = db(c);
  const body = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const reason = noteField(body.reason) ?? null;
  const videoId = await resolveTarget(d, 'video', body.video);
  const exists = await d.prepare('SELECT 1 AS x FROM featured_never WHERE video_id = ?').bind(videoId).first();
  if (exists) throw new HttpError(409, 'already_never', 'Already on the list', { video: 'already_never' });
  const now = Date.now();
  const actor = actorOf(c);
  await audited(c, { kind: 'discovery', id: featuredAudit('never'), action: 'discovery.featured-never', actorId: actor, details: { videoId, reason } }, () =>
    d.prepare('INSERT INTO featured_never (video_id, reason, created_by, created_at) VALUES (?, ?, ?, ?)').bind(videoId, reason, actor, now).run(),
  );
  const named = (await namesOf(d, [{ kind: 'video', id: videoId }])).get(`video:${videoId}`);
  const entry: FeaturedNeverView = { videoId, title: named?.title ?? null, titleLocalized: named?.titleLocalized ?? null, thumbnailUrl: named?.thumbnailUrl ?? null, reason, createdBy: actor, createdAt: iso(now)! };
  return c.json({ success: true, result: { entry } }, 201);
});

app.delete('/featured/never/:videoId', async (c) => {
  needManage(c);
  const d = db(c);
  const videoId = c.req.param('videoId');
  const row = await d.prepare('SELECT reason FROM featured_never WHERE video_id = ?').bind(videoId).first<{ reason: string | null }>();
  if (!row) throw new HttpError(404, 'not_found', 'Not on the list');
  await audited(c, { kind: 'discovery', id: featuredAudit('never'), action: 'discovery.featured-allow', actorId: actorOf(c), previous: { videoId, reason: row.reason } }, () =>
    d.prepare('DELETE FROM featured_never WHERE video_id = ?').bind(videoId).run(),
  );
  return c.json({ success: true, result: { videoId, reason: row.reason } });
});

app.get('/featured/preview', async (c) => {
  const surface = c.req.query('surface') ?? 'home';
  if (!isSurface(surface)) throw new HttpError(400, 'invalid_surface', 'Home or Explore');
  const result = await callVideos<unknown>(c.env, '/featured/preview', { base: '/internal/discovery', query: { surface } });
  return c.json({ success: true, result });
});

export default app;
