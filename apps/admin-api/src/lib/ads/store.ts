/** The stored ads (search migration 0207; docs/features/ads.md): how a row reads, and how it is written. */
import { AD_PRIORITY_WEIGHTS, AD_SURFACES, adWindow, adWindowDays, type AdInput, type AdPriority, type AdSurface, type AdView, type AdWeight } from '@al-ummah/shared-types';
import { brandOriginOfEnv } from '@al-ummah/tenancy';
import type { D1Database } from '../types';

export interface AdRow {
  id: string;
  name: string;
  link_url: string;
  image_key: string;
  video_key: string | null;
  on_home: number;
  on_watch: number;
  starts_at: string | null;
  ends_at: string | null;
  priority: AdWeight;
  enabled: number;
  link_checked_at: string | null;
  link_failures: number;
  created_at: string;
  updated_at: string;
}

const COLUMNS = 'id, name, link_url, image_key, video_key, on_home, on_watch, starts_at, ends_at, priority, enabled, link_checked_at, link_failures, created_at, updated_at';
const PRIORITY_OF = Object.fromEntries(Object.entries(AD_PRIORITY_WEIGHTS).map(([name, weight]) => [weight, name])) as Record<AdWeight, AdPriority>;

export const readAd = (db: D1Database, id: string): Promise<AdRow | null> => db.prepare(`SELECT ${COLUMNS} FROM ads WHERE id = ?`).bind(id).first<AdRow>();

/** Every ad, by position (Home, both, the video page), then the highest priority, then the newest. */
export async function readAds(db: D1Database): Promise<AdRow[]> {
  const { results = [] } = await db.prepare(`SELECT ${COLUMNS} FROM ads ORDER BY on_watch - on_home, priority DESC, created_at DESC, id`).all<AdRow>();
  return results;
}

const surfacesOf = (r: AdRow): AdSurface[] => AD_SURFACES.filter((s) => (s === 'home' ? r.on_home : r.on_watch) === 1);

/** Where a file is served: our own image host. */
function imagesOrigin(env: object): string {
  const origin = brandOriginOfEnv(env, 'images');
  if (!origin) throw new Error('The brand has no image host');
  return origin;
}

export const adMedia = (env: object, r: Pick<AdRow, 'image_key' | 'video_key'>) => ({ image: `${imagesOrigin(env)}${r.image_key}`, video: r.video_key && `${imagesOrigin(env)}${r.video_key}` });

export const adView = (env: object, r: AdRow, counts: { shown: number; opened: number } = { shown: 0, opened: 0 }): AdView => ({
  id: r.id,
  on: r.enabled === 1,
  media: adMedia(env, r),
  name: r.name,
  link: r.link_url,
  surfaces: surfacesOf(r),
  ...adWindowDays(r.starts_at, r.ends_at),
  priority: PRIORITY_OF[r.priority],
  ...counts,
});

/** What an admin chose, as the audit log keeps it (one kind of value a field). */
export const auditFields = (r: AdRow) => ({
  link: r.link_url,
  media: r.video_key ?? r.image_key,
  surfaces: surfacesOf(r),
  ...adWindowDays(r.starts_at, r.ends_at),
  priority: PRIORITY_OF[r.priority],
  enabled: r.enabled === 1,
});

/** The row a form makes. Saving turns an ad on, and its link was just looked at. */
export function rowOf(input: AdInput, name: string, files: Pick<AdRow, 'image_key' | 'video_key'>, now: string): AdRow {
  const window = adWindow(input.firstDay, input.lastDay);
  if (!window) throw new Error('The dates were not checked');
  return {
    id: input.id,
    name,
    link_url: input.link,
    image_key: files.image_key,
    video_key: files.video_key,
    on_home: input.surfaces.includes('home') ? 1 : 0,
    on_watch: input.surfaces.includes('watch') ? 1 : 0,
    starts_at: window.startsAt,
    ends_at: window.endsAt,
    priority: AD_PRIORITY_WEIGHTS[input.priority],
    enabled: 1,
    link_checked_at: now,
    link_failures: 0,
    created_at: now,
    updated_at: now,
  };
}

const WRITTEN = ['name', 'link_url', 'image_key', 'video_key', 'on_home', 'on_watch', 'starts_at', 'ends_at', 'priority', 'enabled', 'link_checked_at', 'link_failures', 'updated_at'] as const;

/**
 * Writes a new ad, or a known one as it was read in `before`. False: somebody added, changed, turned off or deleted it since
 * then (looking at its link and storing its file take seconds), and nothing was written.
 */
export async function writeAd(db: D1Database, r: AdRow, before: AdRow | null, actor: string): Promise<boolean> {
  const values = WRITTEN.map((k) => r[k]);
  const done = await (before
    ? db.prepare(`UPDATE ads SET ${WRITTEN.map((k) => `${k} = ?`).join(', ')} WHERE id = ? AND updated_at = ?`).bind(...values, r.id, before.updated_at)
    : db.prepare(`INSERT INTO ads (${WRITTEN.join(', ')}, id, created_at, created_by) VALUES (${WRITTEN.map(() => '?').join(', ')}, ?, ?, ?) ON CONFLICT (id) DO NOTHING`).bind(...values, r.id, r.created_at, actor)
  ).run();
  return changesOf(done) > 0;
}

/** How many rows a write changed. */
export const changesOf = (result: unknown): number => Number((result as { meta?: { changes?: number } } | undefined)?.meta?.changes ?? 0);
