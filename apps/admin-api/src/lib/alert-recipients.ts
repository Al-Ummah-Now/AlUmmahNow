/**
 * Alert and contact recipients (#1433; shared-types alert-recipients.ts): one admin setting in
 * REPORTS_DB site_settings, read through a per-isolate cache (ALERT_RECIPIENTS_CACHE_MS) so the error
 * ingest, the contact queue and the cost mail never add a D1 read per message. A save writes the
 * audit row and the value in one batch, then mirrors the `status` list into STATUS_DB for the status
 * Worker (best effort: a failed mirror is logged, shown to the admin and retried by the next save,
 * even an unchanged one; the Worker keeps its previous copy until then).
 */
import { brandOfEnv, DEFAULT_TENANT_ID } from '@al-ummah/tenancy';
import { tenantIdOf } from '@al-ummah/tenancy/worker';
import {
  ALERT_RECIPIENTS_CACHE_MS,
  ALERT_RECIPIENTS_SETTINGS_KEY,
  parseAlertRecipients,
  STATUS_ALERT_RECIPIENTS_KEY,
  type AlertRecipientKind,
  type AlertRecipients,
  perTenant,
} from '@al-ummah/shared-types';
import { logger } from './logger';
import { auditOriginJson } from './request-origin';
import type { D1Database } from './types';

export interface AlertRecipientsState {
  recipients: AlertRecipients;
  /** False until an admin saves the setting (the defaults apply). */
  saved: boolean;
  updatedBy: string | null;
  updatedAt: string | null;
}

const cache = perTenant<{ at: number; state: AlertRecipientsState } | null>(() => null);
// Bumped by every write and clear: a read that started before one never puts its older answer in the cache
const cacheVersion = perTenant(() => 0);

export function clearAlertRecipientsCache(): void {
  cache.value = null;
  cacheVersion.value += 1;
}

const defaultState = (supportInbox: string): AlertRecipientsState => ({ recipients: parseAlertRecipients(null, supportInbox), saved: false, updatedBy: null, updatedAt: null });

/** A copy, so a caller changing what it got never changes the cached setting. */
const copyState = (state: AlertRecipientsState): AlertRecipientsState => ({
  ...state,
  recipients: Object.fromEntries(Object.entries(state.recipients).map(([k, v]) => [k, [...v]])) as AlertRecipients,
});

/** The setting (cached); `supportInbox` is the brand's, for the defaults. A failed read is the defaults, never an error, so alerts still go out. */
export async function readAlertRecipientsState(db: D1Database | undefined, supportInbox: string, fresh = false): Promise<AlertRecipientsState> {
  // No database (tests, a Worker without the binding): the defaults, never cached
  if (!db) return defaultState(supportInbox);
  if (!fresh && cache.value && Date.now() - cache.value.at < ALERT_RECIPIENTS_CACHE_MS) return copyState(cache.value.state);
  const version = cacheVersion.value;
  let state = defaultState(supportInbox);
  try {
    const row = await db.prepare('SELECT value, updated_by, updated_at FROM site_settings WHERE key = ?').bind(ALERT_RECIPIENTS_SETTINGS_KEY).first<{ value: string; updated_by: string; updated_at: string }>();
    if (row) state = { recipients: parseAlertRecipients(row.value, supportInbox), saved: true, updatedBy: row.updated_by, updatedAt: row.updated_at };
  } catch (error) {
    logger.warn('[AlertRecipients] Could not read the setting; using the defaults', { error: error instanceof Error ? error.message : String(error) });
    return state;
  }
  if (version === cacheVersion.value) cache.value = { at: Date.now(), state: copyState(state) };
  return state;
}

/** The addresses of one kind of alert. */
export async function alertRecipientsFor(db: D1Database | undefined, kind: AlertRecipientKind, supportInbox: string): Promise<string[]> {
  return [...(await readAlertRecipientsState(db, supportInbox)).recipients[kind]];
}

export interface AlertRecipientsWrite {
  /** False when the value was already saved. */
  changed: boolean;
  /** Whether the status Worker's copy (STATUS_DB) is up to date; false when that copy failed (or there is no STATUS_DB). */
  statusMirrored: boolean;
}

/**
 * Saves a validated value with its audit row. An unchanged value writes nothing but still copies the
 * status list to STATUS_DB, so saving again retries a copy that failed before.
 */
export async function writeAlertRecipients(
  env: { REPORTS_DB: D1Database; STATUS_DB?: D1Database },
  value: AlertRecipients,
  actorId: string,
  now = new Date(),
): Promise<AlertRecipientsWrite> {
  const db = env.REPORTS_DB;
  // The status page is the platform's: its mail goes to Al Ummah Now's list, never another brand's
  const statusDb = tenantIdOf(env) === DEFAULT_TENANT_ID ? env.STATUS_DB : undefined;
  const current = await readAlertRecipientsState(db, brandOfEnv(env).email.support, true);
  const next = JSON.stringify(value);
  if (current.saved && JSON.stringify(current.recipients) === next) {
    return { changed: false, statusMirrored: await mirrorStatusRecipients(statusDb, current.recipients.status, current.updatedAt ?? now.toISOString()) };
  }
  const at = now.toISOString();
  await db.batch([
    db.prepare('INSERT INTO site_settings_log (id, key, old_value, new_value, actor_id, created_at, origin) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(crypto.randomUUID(), ALERT_RECIPIENTS_SETTINGS_KEY, JSON.stringify(current.recipients), next, actorId, at, auditOriginJson()),
    db.prepare('INSERT INTO site_settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at').bind(ALERT_RECIPIENTS_SETTINGS_KEY, next, actorId, at),
  ]);
  cacheVersion.value += 1;
  cache.value = { at: Date.now(), state: copyState({ recipients: value, saved: true, updatedBy: actorId, updatedAt: at }) };
  return { changed: true, statusMirrored: await mirrorStatusRecipients(statusDb, value.status, at) };
}

/** The status Worker's copy (STATUS_DB status_settings). Never throws. */
export async function mirrorStatusRecipients(db: D1Database | undefined, status: string[], at: string): Promise<boolean> {
  if (!db) return false;
  try {
    await db
      .prepare('INSERT INTO status_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
      .bind(STATUS_ALERT_RECIPIENTS_KEY, JSON.stringify(status), at)
      .run();
    return true;
  } catch (error) {
    logger.error('[AlertRecipients] Could not copy the status recipients to STATUS_DB', { error: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

/**
 * Which of these addresses belong to an active admin or super admin account. Error and cost mail goes
 * to those accounts only (Admin notifications, owner 2026-12-05: errors:read and ops:read, which
 * moderators lack), so the page marks every other address, moderators included.
 */
export async function staffAddressesAmong(db: D1Database, addresses: string[]): Promise<string[]> {
  const list = [...new Set(addresses)].slice(0, 40);
  if (!list.length) return [];
  try {
    const { results } = await db
      .prepare(`SELECT lower(email) AS email FROM admin_staff WHERE active = 1 AND role IN ('admin', 'super_admin') AND lower(email) IN (${list.map(() => '?').join(', ')})`)
      .bind(...list)
      .all<{ email: string }>();
    return (results ?? []).map((r) => r.email);
  } catch (error) {
    // Only the page's "not an admin account" marks depend on this; the setting itself is fine
    logger.warn('[AlertRecipients] Could not check which addresses are admin accounts', { count: list.length, error: error instanceof Error ? error.message : String(error) });
    return [];
  }
}

export interface AlertRecipientsChange {
  id: string;
  oldValue: string | null;
  newValue: string;
  actorId: string;
  createdAt: string;
}

export async function readAlertRecipientsHistory(db: D1Database, limit: number): Promise<AlertRecipientsChange[]> {
  const { results } = await db
    .prepare('SELECT id, old_value, new_value, actor_id, created_at FROM site_settings_log WHERE key = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
    .bind(ALERT_RECIPIENTS_SETTINGS_KEY, limit)
    .all<{ id: string; old_value: string | null; new_value: string; actor_id: string; created_at: string }>();
  return (results ?? []).map((r) => ({ id: r.id, oldValue: r.old_value, newValue: r.new_value, actorId: r.actor_id, createdAt: r.created_at }));
}
