/**
 * The one rule for a change that is audited first and then made somewhere else (api-videos, R2, D1, a vendor).
 *
 * The audit row goes in before the change. When the change does not come back as made:
 * - a clear refusal (4xx) changed nothing, so its row goes again;
 * - anything else (5xx, a timeout, a lost answer, an error of our own) may have made the change all the same, so the
 *   row stays, marked failed: the log never misses a change, and never shows a doubtful one as made.
 *
 * A change in more than one step says so with `stored()` as soon as something is kept: from there its row always stays.
 *
 * The mark is `details.failed` in an `{ action, details }` row and a top-level `failed` in a row that holds the new
 * value itself; a value that is not an object is kept as `{ value, failed }`.
 */
import { logger } from '../logger';

interface Statement {
  run(): Promise<unknown>;
}
export interface SettleDb {
  prepare(sql: string): { bind(...values: unknown[]): Statement };
}

/** 408 is a timeout, whoever says it: what it was about may have happened. */
export function refused(error: unknown): boolean {
  const status = (error as { status?: unknown } | null | undefined)?.status;
  return typeof status === 'number' && status >= 400 && status < 500 && status !== 408;
}

const MARK_FAILED = `UPDATE site_settings_log SET new_value = CASE
  WHEN json_valid(new_value) AND json_type(new_value) = 'object' THEN
    json_set(new_value, CASE WHEN json_type(new_value, '$.action') = 'text' THEN '$.details.failed' ELSE '$.failed' END, json('true'))
  ELSE json_object('value', CASE WHEN json_valid(new_value) THEN json(new_value) ELSE new_value END, 'failed', json('true'))
END WHERE id = ?`;

/** A plain (not JSON) value of a settings row, with the mark read back out of it. */
export function settingChange(stored: string): { newValue: string; failed?: true } {
  try {
    const value = JSON.parse(stored) as { value?: unknown; failed?: unknown } | null;
    if (value?.failed === true && typeof value.value === 'string') return { newValue: value.value, failed: true };
  } catch {
    // The plain value itself
  }
  return { newValue: stored };
}

/** Each row on its own: one that cannot be settled never keeps the others, or the error the caller is about to throw. */
async function each(db: SettleDb, ids: string | readonly string[], sql: string, what: string): Promise<void> {
  for (const id of typeof ids === 'string' ? [ids] : ids) {
    try {
      await db.prepare(sql).bind(id).run();
    } catch (error) {
      logger.error(`[Audit] Could not ${what} an audit row`, { auditId: id, error: error instanceof Error ? error.message : String(error) });
    }
  }
}

/** For a change known not to have been made (refused, undone, or nothing to do). */
export const discardAudit = (db: SettleDb, ids: string | readonly string[]) => each(db, ids, 'DELETE FROM site_settings_log WHERE id = ?', 'drop');

/** For a change that failed, or whose outcome is not known. */
export const markAuditFailed = (db: SettleDb, ids: string | readonly string[]) => each(db, ids, MARK_FAILED, 'mark');

/** A later attempt of the same change starts clean. */
export const clearAuditFailed = (db: SettleDb, ids: string | readonly string[]) =>
  each(db, ids, `UPDATE site_settings_log SET new_value = json_remove(new_value, '$.failed', '$.details.failed') WHERE id = ? AND json_valid(new_value)`, 'clear');

/** What becomes of the audit rows of a change that threw `error`. `kept`: part of it was made, or may have been, before. */
export const settleAudit = (db: SettleDb, ids: string | readonly string[], error: unknown, kept = false) =>
  refused(error) && !kept ? discardAudit(db, ids) : markAuditFailed(db, ids);

/** Makes a change whose audit rows are written, and settles them when it throws. */
export async function settled<T>(db: SettleDb, ids: string | readonly string[], change: (stored: () => void) => Promise<T>): Promise<T> {
  let kept = false;
  try {
    return await change(() => {
      kept = true;
    });
  } catch (error) {
    await settleAudit(db, ids, error, kept);
    throw error;
  }
}
