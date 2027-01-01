/**
 * Which sections of the public community guidelines page are hidden (admin Translations page).
 *
 * One `site_settings` row per section (`community-guidelines:<section>` = shown | hidden), so two
 * admins changing different sections never overwrite each other. No row: shown. Every change writes
 * its audit row to `site_settings_log` in the same batch. The texts are not touched.
 */
import type { Context } from 'hono';
import { COMMUNITY_GUIDELINES_SECTIONS, type CommunityGuidelinesSection } from '@al-ummah/shared-types';
import type { AppContext } from '../base';
import { apiError } from './api-error';
import { logger } from './logger';
import { auditOriginJson } from './request-origin';

type Db = AppContext['env']['REPORTS_DB'];

const keyOf = (section: CommunityGuidelinesSection) => `community-guidelines:${section}` as const;

/** The hidden sections, in page order. Throws when the database cannot be read. */
export async function readHiddenGuidelinesSections(db: Db): Promise<CommunityGuidelinesSection[]> {
  const { results } = await db
    .prepare(`SELECT key FROM site_settings WHERE value = 'hidden' AND key IN (${COMMUNITY_GUIDELINES_SECTIONS.map(() => '?').join(', ')})`)
    .bind(...COMMUNITY_GUIDELINES_SECTIONS.map(keyOf))
    .all<{ key: string }>();
  const hidden = new Set(results.map((r) => r.key));
  return COMMUNITY_GUIDELINES_SECTIONS.filter((section) => hidden.has(keyOf(section)));
}

/** Shows or hides one section, with its audit row. False when it already was so (nothing written). */
export async function writeGuidelinesSection(db: Db, section: CommunityGuidelinesSection, hidden: boolean, actorId: string, id: string, now: string): Promise<boolean> {
  const key = keyOf(section);
  const value = hidden ? 'hidden' : 'shown';
  const current = await db.prepare('SELECT value FROM site_settings WHERE key = ?').bind(key).first<{ value: string }>();
  const previous = current?.value ?? 'shown';
  if (previous === value) return false;
  await db.batch([
    db
      .prepare('INSERT INTO site_settings_log (id, key, old_value, new_value, actor_id, created_at, origin) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(id, key, previous, value, actorId, now, auditOriginJson()),
    db
      .prepare(
        'INSERT INTO site_settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at'
      )
      .bind(key, value, actorId, now),
  ]);
  return true;
}

/** GET /public/community-guidelines (src/index.ts), read by the videos site. A failed read is 503: the page then shows every section. */
export async function publicGuidelinesSectionsRoute(c: Context<{ Bindings: { REPORTS_DB: Db } }>): Promise<Response> {
  try {
    return c.json({ hidden: await readHiddenGuidelinesSections(c.env.REPORTS_DB) }, 200, { 'Cache-Control': 'public, max-age=30' });
  } catch (error) {
    logger.warn('[GuidelinesSections] Could not read the hidden sections', { error: error instanceof Error ? error.message : String(error) });
    return apiError(c, 503, 'service_unavailable', undefined, { 'Retry-After': '5', 'Cache-Control': 'no-store' });
  }
}
