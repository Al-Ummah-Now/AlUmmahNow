/**
 * /api/status/* — the videos admin's Status page (docs/status-page/README.md).
 * Writes incidents and scheduled maintenance to the public status page's own D1
 * (STATUS_DB, migrations in apps/status), which the status Worker reads; reads
 * the latest checks from it. Behind authMiddleware + adminMiddleware
 * (src/index.ts); every route needs `status:manage` (admins and super admins).
 * Every change is recorded in admin_audit_log (REPORTS_DB).
 *
 *   GET    /overview                      every component's check (public and internal), 90-day uptime, incidents (open, recent, deleted)
 *   POST   /incidents                     { kind, titleEn, titleAr, status, impact, components, startsAt?, endsAt?, bodyEn, bodyAr }
 *   GET    /incidents/:id                 one incident with its updates
 *   PATCH  /incidents/:id                 { titleEn?, titleAr?, impact?, components?, startsAt?, endsAt? }
 *   POST   /incidents/:id/updates         { status, bodyEn, bodyAr, impact? } — resolved/completed closes it
 *   DELETE /incidents/:id                 soft delete (hidden from the public page, restorable for 30 days)
 *   POST   /incidents/:id/restore
 *   POST   /incidents/:id/purge           delete permanently now
 *
 * Subscriptions (lib/status-notify.ts): posting an incident or an update with a public component
 * queues its announcement to every active subscriber.
 *   GET    /subscriptions                 email counts (no addresses), webhooks, deleted webhooks, the last 20 notifications with delivery counts
 *   POST   /webhooks                      { name, url } → 201 with the signing secret (shown once)
 *   DELETE /webhooks/:id                  soft delete (stops at once, restorable for 30 days)
 *   POST   /webhooks/:id/restore
 *   POST   /webhooks/:id/purge            delete permanently now (with its delivery records)
 *   POST   /subscribers/remove            { email } removes that email subscriber (a support erasure request)
 *   POST   /notifications/:id/retry       queues its failed deliveries again
 */
import { Hono, type Context } from 'hono';
import {
  INCIDENT_IMPACTS,
  INCIDENT_KINDS,
  STATUS_TEXT_LIMITS,
  isClosedStatus,
  isStatusComponentId,
  statusesFor,
  type IncidentKind,
  type StatusComponentId,
} from '@al-ummah/shared-types';
import { hasPermission, normalizeRoles } from '../lib/roles';
import { logger } from '../lib/logger';
import { audit } from '../lib/authModeration';
import type { AdminBindings, AuthContext } from '../base/types';
import type { D1Database } from '../lib/types';
import { announce, newWebhookSecret, retryNotification, validateWebhookUrl } from '../lib/status-notify';

type Env = { Bindings: AdminBindings; Variables: { auth?: AuthContext } };
type C = Context<Env>;

const app = new Hono<Env>();
const actorOf = (c: C) => c.get('auth')?.userId ?? 'unknown';
const ID = /^[A-Za-z0-9_-]{1,64}$/;
/** Deleted incidents and webhooks are purged by the status Worker after this many days. */
export const STATUS_RESTORE_DAYS = 30;

app.use('*', async (c, next) => {
  if (!hasPermission(normalizeRoles(c.get('auth')?.roles), 'status:manage')) {
    logger.warn('[Status] Permission denied', { userId: actorOf(c), path: c.req.path });
    return c.json({ success: false, code: 'forbidden', error: 'The status:manage permission is required' }, 403);
  }
  if (!c.env.STATUS_DB) return c.json({ success: false, code: 'not_configured', error: 'The status page is not configured here' }, 503);
  return next();
});

app.onError((error, c) => {
  if (/no such table/i.test(String((error as Error)?.message))) {
    return c.json({ success: false, code: 'not_ready', error: 'The status page database has not been migrated yet' }, 503);
  }
  logger.error('[Status] Request failed', { path: c.req.path, error: error instanceof Error ? error.message : String(error) });
  return c.json({ success: false, code: 'internal_error', error: 'Internal error' }, 500);
});

const bad = (c: C, error: string) => c.json({ success: false, code: 'bad_request', error }, 400);
const notFound = (c: C) => c.json({ success: false, code: 'not_found', error: 'No such incident' }, 404);

function isIso(v: unknown): v is string {
  return typeof v === 'string' && v.length <= 40 && !Number.isNaN(Date.parse(v));
}
function cleanText(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const s = v.replace(/\r\n?/g, '\n').trim();
  return s && s.length <= max ? s : null;
}

export interface IncidentInput {
  kind: IncidentKind;
  titleEn: string;
  titleAr: string;
  status: string;
  impact: string;
  components: StatusComponentId[];
  startsAt: string;
  endsAt: string | null;
  bodyEn: string;
  bodyAr: string;
}

/** Validates a new incident or maintenance; returns an error message or the clean input. */
export function parseIncidentInput(body: unknown, now = new Date()): IncidentInput | string {
  if (!body || typeof body !== 'object') return 'body must be an object';
  const b = body as Record<string, unknown>;
  if (!(INCIDENT_KINDS as readonly unknown[]).includes(b.kind)) return 'kind must be incident or maintenance';
  const kind = b.kind as IncidentKind;
  const titleEn = cleanText(b.titleEn, STATUS_TEXT_LIMITS.title);
  const titleAr = cleanText(b.titleAr, STATUS_TEXT_LIMITS.title);
  if (!titleEn || !titleAr) return `English and Arabic titles are required (at most ${STATUS_TEXT_LIMITS.title} characters)`;
  const bodyEn = cleanText(b.bodyEn, STATUS_TEXT_LIMITS.body);
  const bodyAr = cleanText(b.bodyAr, STATUS_TEXT_LIMITS.body);
  if (!bodyEn || !bodyAr) return `English and Arabic messages are required (at most ${STATUS_TEXT_LIMITS.body} characters)`;
  const status = typeof b.status === 'string' ? b.status : kind === 'maintenance' ? 'scheduled' : 'investigating';
  if (!statusesFor(kind).includes(status as never)) return `status must be one of ${statusesFor(kind).join(', ')}`;
  const impact = kind === 'maintenance' ? 'maintenance' : typeof b.impact === 'string' ? b.impact : '';
  if (kind === 'incident' && !(INCIDENT_IMPACTS as readonly string[]).includes(impact)) return `impact must be one of ${INCIDENT_IMPACTS.join(', ')}`;
  if (!Array.isArray(b.components) || b.components.length === 0 || !b.components.every(isStatusComponentId)) return 'components must list at least one known component';
  const components = [...new Set(b.components as StatusComponentId[])];
  const startsAt = b.startsAt === undefined || b.startsAt === null ? now.toISOString() : isIso(b.startsAt) ? new Date(b.startsAt).toISOString() : null;
  if (!startsAt) return 'startsAt must be a date';
  let endsAt: string | null = null;
  if (b.endsAt !== undefined && b.endsAt !== null && b.endsAt !== '') {
    if (!isIso(b.endsAt)) return 'endsAt must be a date';
    endsAt = new Date(b.endsAt).toISOString();
    if (endsAt <= startsAt) return 'endsAt must be after startsAt';
  }
  if (kind === 'maintenance' && !endsAt) return 'maintenance needs an end time';
  return { kind, titleEn, titleAr, status, impact, components, startsAt, endsAt, bodyEn, bodyAr };
}

/** 90-day uptime like the public page (apps/status state.ts): major down, partial 30%, degraded up; null without runs. */
export function uptimeShare(d: { operational: number; degraded: number; partial: number; major: number }): number | null {
  const counted = d.operational + d.degraded + d.partial + d.major;
  return counted ? Math.floor((1 - (d.major + 0.3 * d.partial) / counted) * 10_000) / 10_000 : null;
}

interface Row {
  id: string;
  kind: IncidentKind;
  title_en: string;
  title_ar: string;
  status: string;
  impact: string;
  components: string;
  starts_at: string;
  ends_at: string | null;
  resolved_at: string | null;
  created_at: string;
  created_by: string;
  updated_at: string;
  updated_by: string;
  deleted_at: string | null;
  deleted_by: string | null;
}

function toIncident(r: Row) {
  let components: string[] = [];
  try {
    components = JSON.parse(r.components);
  } catch {
    components = [];
  }
  return {
    id: r.id,
    kind: r.kind,
    titleEn: r.title_en,
    titleAr: r.title_ar,
    status: r.status,
    impact: r.impact,
    components,
    startsAt: r.starts_at,
    endsAt: r.ends_at,
    resolvedAt: r.resolved_at,
    createdAt: r.created_at,
    createdBy: r.created_by,
    updatedAt: r.updated_at,
    updatedBy: r.updated_by,
    deletedAt: r.deleted_at,
    purgeAfter: r.deleted_at ? new Date(Date.parse(r.deleted_at) + STATUS_RESTORE_DAYS * 86_400_000).toISOString() : null,
  };
}

async function updatesOf(db: D1Database, ids: string[]) {
  if (!ids.length) return [];
  const rows = (await db
    .prepare(`SELECT id, incident_id, status, body_en, body_ar, created_at, created_by FROM incident_updates WHERE incident_id IN (${ids.map(() => '?').join(',')}) ORDER BY created_at DESC`)
    .bind(...ids)
    .all<{ id: string; incident_id: string; status: string; body_en: string; body_ar: string; created_at: string; created_by: string }>()).results ?? [];
  return rows.map((u) => ({ id: u.id, incidentId: u.incident_id, status: u.status, bodyEn: u.body_en, bodyAr: u.body_ar, createdAt: u.created_at, createdBy: u.created_by }));
}

async function withUpdates(db: D1Database, rows: Row[]) {
  const updates = await updatesOf(db, rows.map((r) => r.id));
  return rows.map((r) => ({ ...toIncident(r), updates: updates.filter((u) => u.incidentId === r.id) }));
}

async function load(db: D1Database, id: string): Promise<Row | null> {
  return db.prepare('SELECT * FROM incidents WHERE id = ?').bind(id).first<Row>();
}

app.get('/overview', async (c) => {
  const db = c.env.STATUS_DB!;
  const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const from = new Date(Date.now() - 89 * 86_400_000).toISOString().slice(0, 10);
  const [checks, uptime, open, recent, deleted] = await Promise.all([
    db.prepare('SELECT component, state, raw, since, checked_at, latency_ms, detail, alert_open FROM component_state').all(),
    // One row per component (daily is keyed by component, day): small and indexed
    db.prepare('SELECT component, SUM(operational) AS operational, SUM(degraded) AS degraded, SUM(partial) AS partial, SUM(major) AS major FROM daily WHERE day >= ? GROUP BY component').bind(from).all<{ component: string; operational: number; degraded: number; partial: number; major: number }>(),
    db.prepare('SELECT * FROM incidents WHERE deleted_at IS NULL AND resolved_at IS NULL ORDER BY starts_at DESC LIMIT 100').all<Row>(),
    db.prepare('SELECT * FROM incidents WHERE deleted_at IS NULL AND resolved_at IS NOT NULL AND resolved_at >= ? ORDER BY resolved_at DESC LIMIT 50').bind(since).all<Row>(),
    db.prepare('SELECT * FROM incidents WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC LIMIT 50').all<Row>(),
  ]);
  return c.json({
    success: true,
    result: {
      checks: checks.results ?? [],
      uptime90: Object.fromEntries((uptime.results ?? []).map((u) => [u.component, uptimeShare(u)])),
      open: await withUpdates(db, open.results ?? []),
      recent: await withUpdates(db, recent.results ?? []),
      deleted: (deleted.results ?? []).map(toIncident),
    },
  });
});

app.get('/incidents/:id', async (c) => {
  const id = c.req.param('id');
  if (!ID.test(id)) return notFound(c);
  const row = await load(c.env.STATUS_DB!, id);
  if (!row) return notFound(c);
  return c.json({ success: true, result: (await withUpdates(c.env.STATUS_DB!, [row]))[0] });
});

app.post('/incidents', async (c) => {
  const parsed = parseIncidentInput(await c.req.json().catch(() => null));
  if (typeof parsed === 'string') return bad(c, parsed);
  const db = c.env.STATUS_DB!;
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const actor = actorOf(c);
  const closed = isClosedStatus(parsed.status) ? now : null;
  const firstUpdateId = crypto.randomUUID();
  await db.batch([
    db
      .prepare(`INSERT INTO incidents (id, kind, title_en, title_ar, status, impact, components, starts_at, ends_at, resolved_at, created_at, created_by, updated_at, updated_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(id, parsed.kind, parsed.titleEn, parsed.titleAr, parsed.status, parsed.impact, JSON.stringify(parsed.components), parsed.startsAt, parsed.endsAt, closed, now, actor, now, actor),
    db.prepare('INSERT INTO incident_updates (id, incident_id, status, body_en, body_ar, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(firstUpdateId, id, parsed.status, parsed.bodyEn, parsed.bodyAr, now, actor),
  ]);
  await audit(c.env.REPORTS_DB, { actorId: actor, action: `status.${parsed.kind}.create`, targetType: 'status_incident', targetId: id, metadata: { status: parsed.status, impact: parsed.impact, components: parsed.components } });
  await announce(c.env, { incidentId: id, updateId: firstUpdateId, event: closed ? 'resolved' : 'created', components: parsed.components });
  const row = await load(db, id);
  return c.json({ success: true, result: (await withUpdates(db, [row!]))[0] }, 201);
});

app.patch('/incidents/:id', async (c) => {
  const id = c.req.param('id');
  if (!ID.test(id)) return notFound(c);
  const db = c.env.STATUS_DB!;
  const row = await load(db, id);
  if (!row || row.deleted_at) return notFound(c);
  const b = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const next = parseIncidentInput(
    {
      kind: row.kind,
      titleEn: b.titleEn ?? row.title_en,
      titleAr: b.titleAr ?? row.title_ar,
      status: row.status,
      impact: b.impact ?? row.impact,
      components: b.components ?? JSON.parse(row.components),
      startsAt: b.startsAt ?? row.starts_at,
      endsAt: b.endsAt === undefined ? row.ends_at : b.endsAt,
      bodyEn: '-',
      bodyAr: '-',
    },
    new Date(row.starts_at),
  );
  if (typeof next === 'string') return bad(c, next);
  const now = new Date().toISOString();
  await db
    .prepare('UPDATE incidents SET title_en = ?, title_ar = ?, impact = ?, components = ?, starts_at = ?, ends_at = ?, updated_at = ?, updated_by = ? WHERE id = ?')
    .bind(next.titleEn, next.titleAr, next.impact, JSON.stringify(next.components), next.startsAt, next.endsAt, now, actorOf(c), id)
    .run();
  await audit(c.env.REPORTS_DB, { actorId: actorOf(c), action: `status.${row.kind}.edit`, targetType: 'status_incident', targetId: id, metadata: { fields: Object.keys(b) } });
  return c.json({ success: true, result: (await withUpdates(db, [(await load(db, id))!]))[0] });
});

app.post('/incidents/:id/updates', async (c) => {
  const id = c.req.param('id');
  if (!ID.test(id)) return notFound(c);
  const db = c.env.STATUS_DB!;
  const row = await load(db, id);
  if (!row || row.deleted_at) return notFound(c);
  const b = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const status = typeof b.status === 'string' ? b.status : '';
  if (!statusesFor(row.kind).includes(status as never)) return bad(c, `status must be one of ${statusesFor(row.kind).join(', ')}`);
  const bodyEn = cleanText(b.bodyEn, STATUS_TEXT_LIMITS.body);
  const bodyAr = cleanText(b.bodyAr, STATUS_TEXT_LIMITS.body);
  if (!bodyEn || !bodyAr) return bad(c, `English and Arabic messages are required (at most ${STATUS_TEXT_LIMITS.body} characters)`);
  let impact = row.impact;
  if (b.impact !== undefined) {
    if (row.kind !== 'incident' || !(INCIDENT_IMPACTS as readonly unknown[]).includes(b.impact)) return bad(c, `impact must be one of ${INCIDENT_IMPACTS.join(', ')}`);
    impact = b.impact as string;
  }
  const now = new Date().toISOString();
  const actor = actorOf(c);
  const resolvedAt = isClosedStatus(status) ? (row.resolved_at ?? now) : null;
  const updateId = crypto.randomUUID();
  await db.batch([
    db.prepare('INSERT INTO incident_updates (id, incident_id, status, body_en, body_ar, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(updateId, id, status, bodyEn, bodyAr, now, actor),
    db.prepare('UPDATE incidents SET status = ?, impact = ?, resolved_at = ?, updated_at = ?, updated_by = ? WHERE id = ?').bind(status, impact, resolvedAt, now, actor, id),
  ]);
  await audit(c.env.REPORTS_DB, { actorId: actor, action: `status.${row.kind}.update`, targetType: 'status_incident', targetId: id, metadata: { status, impact } });
  await announce(c.env, { incidentId: id, updateId, event: isClosedStatus(status) ? 'resolved' : 'updated', components: JSON.parse(row.components) as string[] });
  return c.json({ success: true, result: (await withUpdates(db, [(await load(db, id))!]))[0] }, 201);
});

app.delete('/incidents/:id', async (c) => {
  const id = c.req.param('id');
  if (!ID.test(id)) return notFound(c);
  const db = c.env.STATUS_DB!;
  const row = await load(db, id);
  if (!row || row.deleted_at) return notFound(c);
  const now = new Date().toISOString();
  await db.prepare('UPDATE incidents SET deleted_at = ?, deleted_by = ? WHERE id = ?').bind(now, actorOf(c), id).run();
  await audit(c.env.REPORTS_DB, { actorId: actorOf(c), action: `status.${row.kind}.delete`, targetType: 'status_incident', targetId: id });
  return c.json({ success: true, result: toIncident((await load(db, id))!) });
});

app.post('/incidents/:id/restore', async (c) => {
  const id = c.req.param('id');
  if (!ID.test(id)) return notFound(c);
  const db = c.env.STATUS_DB!;
  const row = await load(db, id);
  if (!row || !row.deleted_at) return notFound(c);
  await db.prepare('UPDATE incidents SET deleted_at = NULL, deleted_by = NULL, updated_at = ?, updated_by = ? WHERE id = ?').bind(new Date().toISOString(), actorOf(c), id).run();
  await audit(c.env.REPORTS_DB, { actorId: actorOf(c), action: `status.${row.kind}.restore`, targetType: 'status_incident', targetId: id });
  return c.json({ success: true, result: toIncident((await load(db, id))!) });
});

app.post('/incidents/:id/purge', async (c) => {
  const id = c.req.param('id');
  if (!ID.test(id)) return notFound(c);
  const db = c.env.STATUS_DB!;
  const row = await load(db, id);
  // Only a deleted incident can be purged: deleting first keeps the 30-day restore window the default
  if (!row || !row.deleted_at) return notFound(c);
  await db.batch([db.prepare('DELETE FROM incident_updates WHERE incident_id = ?').bind(id), db.prepare('DELETE FROM incidents WHERE id = ?').bind(id)]);
  await audit(c.env.REPORTS_DB, { actorId: actorOf(c), action: `status.${row.kind}.purge`, targetType: 'status_incident', targetId: id });
  return c.json({ success: true, result: { id } });
});

// ------------------------------------------------------------ subscriptions

const WEBHOOK_NAME_MAX = 80;
const MAX_WEBHOOKS = 20;

interface WebhookRow {
  id: string;
  name: string | null;
  address: string;
  created_at: string;
  created_by: string | null;
  deleted_at: string | null;
  deleted_by: string | null;
}

const purgeAfterOf = (deletedAt: string) => new Date(Date.parse(deletedAt) + STATUS_RESTORE_DAYS * 86_400_000).toISOString();
const webhookNotFound = (c: C) => c.json({ success: false, code: 'not_found', error: 'No such webhook' }, 404);
const loadWebhook = (db: D1Database, id: string) =>
  db.prepare("SELECT id, name, address, created_at, created_by, deleted_at, deleted_by FROM subscribers WHERE id = ? AND kind = 'webhook'").bind(id).first<WebhookRow>();
const activeWebhookCount = async (db: D1Database) =>
  Number((await db.prepare("SELECT COUNT(*) AS n FROM subscribers WHERE kind = 'webhook' AND deleted_at IS NULL").first<{ n: number }>())?.n ?? 0);
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

app.get('/subscriptions', async (c) => {
  const db = c.env.STATUS_DB!;
  const purgeBefore = new Date(Date.now() - STATUS_RESTORE_DAYS * 86_400_000).toISOString();
  const [counts, webhooks, deleted, notes] = await Promise.all([
    db.prepare("SELECT status, COUNT(*) AS n FROM subscribers WHERE kind = 'email' GROUP BY status").all<{ status: string; n: number }>(),
    db.prepare("SELECT id, name, address, created_at, created_by, deleted_at, deleted_by FROM subscribers WHERE kind = 'webhook' AND deleted_at IS NULL ORDER BY created_at").all<WebhookRow>(),
    // Deleted webhooks still in their restore window (the daily prune deletes older ones)
    db.prepare("SELECT id, name, address, created_at, created_by, deleted_at, deleted_by FROM subscribers WHERE kind = 'webhook' AND deleted_at IS NOT NULL AND deleted_at >= ? ORDER BY deleted_at DESC LIMIT 50").bind(purgeBefore).all<WebhookRow>(),
    db
      .prepare(
        `SELECT n.id, n.incident_id, n.event, n.created_at, n.fanned_out_at, n.recipients, i.title_en, i.title_ar, i.kind,
           (SELECT COUNT(*) FROM deliveries d WHERE d.notification_id = n.id AND d.status IN ('sent', 'sunk')) AS sent,
           (SELECT COUNT(*) FROM deliveries d WHERE d.notification_id = n.id AND d.status = 'failed') AS failed,
           (SELECT COUNT(*) FROM deliveries d WHERE d.notification_id = n.id AND d.status = 'queued') AS queued
         FROM notifications n LEFT JOIN incidents i ON i.id = n.incident_id ORDER BY n.created_at DESC LIMIT 20`,
      )
      .all<Record<string, unknown>>(),
  ]);
  const count = (s: string) => Number((counts.results ?? []).find((r) => r.status === s)?.n ?? 0);
  // Last outcome per webhook: shown next to it so a broken endpoint is visible
  const lastByHook = new Map<string, { status: string; error: string | null; at: string }>();
  for (const w of webhooks.results ?? []) {
    const d = await db.prepare('SELECT status, error, updated_at FROM deliveries WHERE subscriber_id = ? ORDER BY updated_at DESC LIMIT 1').bind(w.id).first<{ status: string; error: string | null; updated_at: string }>();
    if (d) lastByHook.set(w.id, { status: d.status, error: d.error, at: d.updated_at });
  }
  return c.json({
    success: true,
    result: {
      email: { active: count('active'), pending: count('pending') },
      webhooks: (webhooks.results ?? []).map((w) => ({ id: w.id, name: w.name ?? '', url: w.address, createdAt: w.created_at, createdBy: w.created_by, last: lastByHook.get(w.id) ?? null })),
      deletedWebhooks: (deleted.results ?? []).map((w) => ({
        id: w.id,
        name: w.name ?? '',
        url: w.address,
        createdAt: w.created_at,
        createdBy: w.created_by,
        deletedAt: w.deleted_at!,
        deletedBy: w.deleted_by,
        purgeAfter: purgeAfterOf(w.deleted_at!),
      })),
      notifications: (notes.results ?? []).map((n) => ({
        id: n.id as string,
        incidentId: n.incident_id as string,
        kind: (n.kind as string | null) ?? null,
        titleEn: (n.title_en as string | null) ?? null,
        titleAr: (n.title_ar as string | null) ?? null,
        event: n.event as string,
        createdAt: n.created_at as string,
        fannedOutAt: (n.fanned_out_at as string | null) ?? null,
        recipients: n.recipients === null ? null : Number(n.recipients),
        sent: Number(n.sent ?? 0),
        failed: Number(n.failed ?? 0),
        queued: Number(n.queued ?? 0),
      })),
    },
  });
});

app.post('/webhooks', async (c) => {
  const b = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const name = cleanText(b.name, WEBHOOK_NAME_MAX);
  if (!name) return bad(c, `name is required (at most ${WEBHOOK_NAME_MAX} characters)`);
  const checked = validateWebhookUrl(b.url, c.env.ENVIRONMENT);
  if ('error' in checked) return bad(c, checked.error);
  const db = c.env.STATUS_DB!;
  // Deleted webhooks waiting in their restore window do not count against the limit
  if ((await activeWebhookCount(db)) >= MAX_WEBHOOKS) return bad(c, `at most ${MAX_WEBHOOKS} webhooks`);
  const existing = await db.prepare("SELECT id, deleted_at FROM subscribers WHERE kind = 'webhook' AND address = ?").bind(checked.url).first<{ id: string; deleted_at: string | null }>();
  if (existing?.deleted_at) {
    // One row per URL (UNIQUE (kind, address)): restore the deleted one, or delete it permanently first
    return c.json({ success: false, code: 'webhook_deleted', error: 'This URL belongs to a recently deleted webhook: restore it or delete it permanently first' }, 409);
  }
  if (existing) return c.json({ success: false, code: 'conflict', error: 'This URL is already registered' }, 409);
  const id = crypto.randomUUID();
  const secret = newWebhookSecret();
  const now = new Date().toISOString();
  await db
    .prepare("INSERT INTO subscribers (id, kind, address, locale, name, status, secret, created_at, created_by, confirmed_at) VALUES (?, 'webhook', ?, 'en', ?, 'active', ?, ?, ?, ?)")
    .bind(id, checked.url, name, secret, now, actorOf(c), now)
    .run();
  await audit(c.env.REPORTS_DB, { actorId: actorOf(c), action: 'status.webhook.create', targetType: 'status_webhook', targetId: id, metadata: { name, host: new URL(checked.url).host } });
  return c.json({ success: true, result: { id, name, url: checked.url, createdAt: now, secret } }, 201);
});

/** Soft delete: fan-out and delivery skip it at once; restorable for 30 days, then the status Worker's prune deletes it. */
app.delete('/webhooks/:id', async (c) => {
  const id = c.req.param('id');
  if (!ID.test(id)) return webhookNotFound(c);
  const db = c.env.STATUS_DB!;
  const row = await loadWebhook(db, id);
  if (!row || row.deleted_at) return webhookNotFound(c);
  const now = new Date().toISOString();
  await db.prepare("UPDATE subscribers SET deleted_at = ?, deleted_by = ? WHERE id = ? AND kind = 'webhook' AND deleted_at IS NULL").bind(now, actorOf(c), id).run();
  await audit(c.env.REPORTS_DB, { actorId: actorOf(c), action: 'status.webhook.delete', targetType: 'status_webhook', targetId: id, metadata: { name: row.name, host: hostOf(row.address) } });
  return c.json({ success: true, result: { id, deletedAt: now, purgeAfter: purgeAfterOf(now) } });
});

app.post('/webhooks/:id/restore', async (c) => {
  const id = c.req.param('id');
  if (!ID.test(id)) return webhookNotFound(c);
  const db = c.env.STATUS_DB!;
  const row = await loadWebhook(db, id);
  if (!row || !row.deleted_at) return webhookNotFound(c);
  if ((await activeWebhookCount(db)) >= MAX_WEBHOOKS) return bad(c, `at most ${MAX_WEBHOOKS} webhooks`);
  await db.prepare("UPDATE subscribers SET deleted_at = NULL, deleted_by = NULL WHERE id = ? AND kind = 'webhook'").bind(id).run();
  await audit(c.env.REPORTS_DB, { actorId: actorOf(c), action: 'status.webhook.restore', targetType: 'status_webhook', targetId: id, metadata: { name: row.name, host: hostOf(row.address) } });
  return c.json({ success: true, result: { id, name: row.name ?? '', url: row.address, createdAt: row.created_at } });
});

app.post('/webhooks/:id/purge', async (c) => {
  const id = c.req.param('id');
  if (!ID.test(id)) return webhookNotFound(c);
  const db = c.env.STATUS_DB!;
  const row = await loadWebhook(db, id);
  // Only a deleted webhook can be purged: deleting first keeps the 30-day restore window the default
  if (!row || !row.deleted_at) return webhookNotFound(c);
  const del = await db.prepare("DELETE FROM subscribers WHERE id = ? AND kind = 'webhook' AND deleted_at IS NOT NULL").bind(id).run();
  if (!((del.meta as { changes?: number } | undefined)?.changes ?? 0)) return webhookNotFound(c);
  await db.prepare('DELETE FROM deliveries WHERE subscriber_id = ?').bind(id).run();
  await audit(c.env.REPORTS_DB, { actorId: actorOf(c), action: 'status.webhook.purge', targetType: 'status_webhook', targetId: id, metadata: { name: row.name, host: hostOf(row.address) } });
  return c.json({ success: true, result: { id } });
});

app.post('/subscribers/remove', async (c) => {
  const b = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const email = typeof b.email === 'string' ? b.email.trim().toLowerCase() : '';
  if (!email || email.length > 254 || !email.includes('@')) return bad(c, 'email must be an email address');
  const db = c.env.STATUS_DB!;
  const row = await db.prepare("SELECT id FROM subscribers WHERE kind = 'email' AND address = ?").bind(email).first<{ id: string }>();
  // The audit row never holds the address: only whether one was removed
  if (row) await db.batch([db.prepare('DELETE FROM deliveries WHERE subscriber_id = ?').bind(row.id), db.prepare('DELETE FROM subscribers WHERE id = ?').bind(row.id)]);
  await audit(c.env.REPORTS_DB, { actorId: actorOf(c), action: 'status.subscriber.remove', targetType: 'status_subscriber', targetId: row?.id ?? 'none', metadata: { removed: !!row } });
  return c.json({ success: true, result: { removed: !!row } });
});

app.post('/notifications/:id/retry', async (c) => {
  const id = c.req.param('id');
  if (!ID.test(id)) return c.json({ success: false, code: 'not_found', error: 'No such notification' }, 404);
  const out = await retryNotification(c.env, id);
  if (out === 'gone') return c.json({ success: false, code: 'not_found', error: 'No such notification' }, 404);
  if (!out) return c.json({ success: false, code: 'unavailable', error: 'Could not queue the deliveries' }, 503);
  await audit(c.env.REPORTS_DB, { actorId: actorOf(c), action: 'status.notification.retry', targetType: 'status_notification', targetId: id, metadata: { queued: out.queued } });
  return c.json({ success: true, result: out });
});

export default app;
