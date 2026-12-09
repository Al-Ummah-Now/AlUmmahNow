/**
 * Alert and contact recipients (#1433; shared-types alert-recipients.ts): one admin setting in
 * REPORTS_DB site_settings, read through a per-isolate cache (ALERT_RECIPIENTS_CACHE_MS) so the error
 * ingest, the contact queue and the cost mail never add a D1 read per message. A save writes the
 * audit row and the value in one batch, then mirrors the `status` list into STATUS_DB for the status
 * Worker (best effort: a failed mirror is logged and retried by the next save; the Worker keeps the
 * default until then).
 */
import {
  ALERT_RECIPIENTS_CACHE_MS,
  ALERT_RECIPIENTS_SETTINGS_KEY,
  parseAlertRecipients,
  STATUS_ALERT_RECIPIENTS_KEY,
  type AlertRecipientKind,
  type AlertRecipients,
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

let cache: { at: number; state: AlertRecipientsState } | null = null;

export function clearAlertRecipientsCache(): void {
  cache = null;
}

/** The setting (cached); a failed read is the defaults, never an error, so alerts still go out. */
export async function readAlertRecipientsState(db: D1Database | undefined, fresh = false): Promise<AlertRecipientsState> {
  if (!fresh && cache && Date.now() - cache.at < ALERT_RECIPIENTS_CACHE_MS) return cache.state;
  let state: AlertRecipientsState = { recipients: parseAlertRecipients(null), saved: false, updatedBy: null, updatedAt: null };
  try {
    const row = await db?.prepare('SELECT value, updated_by, updated_at FROM site_settings WHERE key = ?').bind(ALERT_RECIPIENTS_SETTINGS_KEY).first<{ value: string; updated_by: string; updated_at: string }>();
    if (row) state = { recipients: parseAlertRecipients(row.value), saved: true, updatedBy: row.updated_by, updatedAt: row.updated_at };
  } catch (error) {
    logger.warn('[AlertRecipients] Could not read the setting; using the defaults', { error: error instanceof Error ? error.message : String(error) });
    return state;
  }
  cache = { at: Date.now(), state };
  return state;
}

/** The addresses of one kind of alert. */
export async function alertRecipientsFor(db: D1Database | undefined, kind: AlertRecipientKind): Promise<string[]> {
  return (await readAlertRecipientsState(db)).recipients[kind];
}

/** Saves a validated value with its audit row; false when nothing changed. */
export async function writeAlertRecipients(
  env: { REPORTS_DB: D1Database; STATUS_DB?: D1Database },
  value: AlertRecipients,
  actorId: string,
  now = new Date(),
): Promise<boolean> {
  const db = env.REPORTS_DB;
  const current = await readAlertRecipientsState(db, true);
  const next = JSON.stringify(value);
  if (current.saved && JSON.stringify(current.recipients) === next) return false;
  const at = now.toISOString();
  await db.batch([
    db.prepare('INSERT INTO site_settings_log (id, key, old_value, new_value, actor_id, created_at, origin) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(crypto.randomUUID(), ALERT_RECIPIENTS_SETTINGS_KEY, JSON.stringify(current.recipients), next, actorId, at, auditOriginJson()),
    db.prepare('INSERT INTO site_settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at').bind(ALERT_RECIPIENTS_SETTINGS_KEY, next, actorId, at),
  ]);
  cache = { at: Date.now(), state: { recipients: value, saved: true, updatedBy: actorId, updatedAt: at } };
  await mirrorStatusRecipients(env.STATUS_DB, value.status, at);
  return true;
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
 * Which of these addresses belong to an active admin account. Error and cost mail goes to admin
 * accounts only (Admin notifications, owner 2026-12-05), so the page marks the other addresses.
 */
export async function staffAddressesAmong(db: D1Database, addresses: string[]): Promise<string[]> {
  const list = [...new Set(addresses)].slice(0, 40);
  if (!list.length) return [];
  try {
    const { results } = await db
      .prepare(`SELECT lower(email) AS email FROM admin_staff WHERE active = 1 AND lower(email) IN (${list.map(() => '?').join(', ')})`)
      .bind(...list)
      .all<{ email: string }>();
    return (results ?? []).map((r) => r.email);
  } catch {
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
