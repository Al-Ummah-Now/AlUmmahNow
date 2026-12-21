/** Where a job's details lead in the admin: its item, its failure on the Errors page, its own specialist page. */
import { jobRef, type JobHead } from '@al-ummah/shared-types';
import type { D1Database } from '../types';

/** The Errors page's keys of a job's failure, as its own producer reports it */
const ERROR_KEYS: Readonly<Record<string, (native: string, ref: Record<string, string>) => string[]>> = {
  admin: (id) => [`admin-job:${id}`, `import-attach:${id}`],
  transcode: (id) => [`media-transcode:${id}`],
  removal: (id) => [`media-bunny-removal:${id}`],
  backfill: (id) => [`media-backfill-run:${id}`],
  caption: (id) => [`caption-job:${id}`],
  short_run: (id) => [`short-suggest:${id}`],
  short_extract: (id) => [`short-extract:${id}`],
  youtube: (id) => [`youtube-import:${id}`],
  account_event: (id) => [`account-event:${id}`],
  release_note: (id) => [`release-notes:${id}`],
  newsletter_mail: (id) => [`newsletter-issue:${id}`],
  cost_mail: (_id, ref) => [`cost-email:${ref.fingerprint}:${ref.userId}`],
  incident: (id) => [`status-notify:${id}`],
  incident_mail: (id) => [`status-notify:${id}`],
  dub_track: (_id, ref) => [`audio-track:${ref.videoId}:${ref.trackId}`],
  dub_package: (_id, ref) => [`audio-package:${ref.videoId}`],
  publish: (_id, ref) => [`scheduled-publish:${ref.videoId}`],
  app_index: () => ['app-release-index:stale'],
  dead_letter: (id) => [`dlq:${id}`],
};
/** The source's own id, behind the `<source>:` the projection puts in front */
export const nativeId = (head: Pick<JobHead, 'id' | 'src'>): string => head.id.slice(head.src.length + 1);

export async function errorsLink(db: D1Database, environment: string, head: JobHead): Promise<string | null> {
  const keys = ERROR_KEYS[head.src]?.(nativeId(head), jobRef(head)).map((k) => k.slice(0, 160)) ?? [];
  if (!keys.length) return null;
  const row = await db.prepare(`SELECT group_id FROM error_actions WHERE environment = ? AND item_key IN (${keys.map(() => '?').join(', ')}) AND status IN ('open', 'retrying') LIMIT 1`).bind(environment, ...keys).first<{ group_id: string }>();
  return row ? `/errors/${encodeURIComponent(row.group_id)}` : null;
}

const ITEMS: Readonly<Record<string, (id: string) => string>> = {
  video: (id) => `/videos/${id}`,
  channel: (id) => `/channels/${id}`,
  user: (id) => `/users/${id}`,
  contact: (id) => `/contact/${id}`,
  import: (id) => `/imports/${id}`,
  newsletter: () => '/newsletter',
  incident: () => '/status',
  component: () => '/status/checks',
  release: () => '/release-notes',
};
export const itemLink = (head: Pick<JobHead, 'item_kind' | 'item_id'>): string | null => (head.item_kind && head.item_id ? ITEMS[head.item_kind]?.(encodeURIComponent(head.item_id)) ?? null : null);

/** The page that knows this kind of job best, if there is one */
export function sourceLink(head: Pick<JobHead, 'id' | 'src' | 'item_id'>): string | null {
  const id = encodeURIComponent(nativeId(head));
  switch (head.src) {
    case 'transcode':
      return '/media/troubleshooting';
    case 'removal':
    case 'backfill':
      return '/media/backfill';
    case 'caption':
      return '/operations/caption-jobs';
    case 'short_run':
      return `/operations/shorts-jobs/runs/${id}`;
    case 'short_extract':
      return `/operations/shorts-jobs/extracts/${id}`;
    case 'review':
      return '/moderation/review';
    case 'category':
      return '/category-suggestions';
    case 'social_post':
    case 'social_webhook':
      return '/social/activity';
    case 'release_note':
      return '/release-notes';
    case 'app_index':
      return '/mobile-apps';
    case 'cost':
    case 'cost_mail':
      return '/costs';
    case 'incident':
    case 'incident_mail':
      return '/status';
    case 'probe':
      return '/status/checks';
    default:
      return null;
  }
}
