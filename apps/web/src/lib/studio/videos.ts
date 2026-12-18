/** The Videos tab's filters in the URL, and what each row can do (spec §4.4.1). */

import type { StudioProcessingFailure, StudioVideoStatus } from '@al-ummah/shared-types';
import { can, type StudioRole } from './permissions';

/** POST /api/videos/bulk-* takes at most this many. */
export const MAX_BULK_SELECTION = 50;
/** Edit runs in batches (PATCH /api/videos/bulk), so it takes a larger selection. */
export const MAX_BULK_EDIT_SELECTION = 500;

/**
 * 'deleted' is Recently deleted (soft deletes, restorable for 30 days). 'needs_attention' is every
 * video with a problem the creator can act on, whatever its own status (shared-types studio-attention.ts).
 */
const STATUSES = ['all', 'published', 'scheduled', 'drafts', 'processing', 'in_review', 'not_approved', 'failed', 'needs_attention', 'deleted'] as const;

export type VideosStatus = 'all' | StudioVideoStatus | 'deleted' | 'needs_attention';
export const SORTS = ['newest', 'oldest', 'views', 'title'] as const;
export const VISIBILITY = ['all', 'public', 'private'] as const;
export const TYPES = ['all', 'videos', 'shorts'] as const;
export const DURATIONS = ['all', 'short', 'medium', 'long'] as const;
/** Uploaded within the last N days (api-videos UPLOADED_WITHIN_DAYS) */
export const UPLOADED = ['all', '7d', '30d', '90d', '365d'] as const;
const VIEWS = ['list', 'calendar'] as const;
const CALENDAR_VIEWS = ['month', 'week', 'day'] as const;

export interface VideosQuery {
  status: VideosStatus;
  q: string;
  sort: (typeof SORTS)[number];
  visibility: (typeof VISIBILITY)[number];
  type: (typeof TYPES)[number];
  duration: (typeof DURATIONS)[number];
  uploaded: (typeof UPLOADED)[number];
  category: string;
  language: string;
  hasTitleSuggestion?: 'true' | undefined;
  /** Only videos with an open duplicate group (api-videos duplicates=true) */
  duplicates?: 'true' | undefined;
  view: (typeof VIEWS)[number];
  calendarView: (typeof CALENDAR_VIEWS)[number];
}

function oneOf<T extends string>(value: string | null, allowed: readonly T[]): T {
  return allowed.includes(value as T) ? (value as T) : allowed[0];
}

export function parseVideosQuery(params: URLSearchParams): VideosQuery {
  return {
    status: oneOf(params.get('status'), STATUSES),
    q: params.get('q') ?? '',
    sort: oneOf(params.get('sort'), SORTS),
    visibility: oneOf(params.get('visibility'), VISIBILITY),
    type: oneOf(params.get('type'), TYPES),
    duration: oneOf(params.get('duration'), DURATIONS),
    uploaded: oneOf(params.get('uploaded'), UPLOADED),
    category: params.get('category') ?? '',
    language: params.get('language') ?? '',
    ...(params.get('hasTitleSuggestion') === 'true' ? { hasTitleSuggestion: 'true' as const } : {}),
    ...(params.get('duplicates') === 'true' ? { duplicates: 'true' as const } : {}),
    view: oneOf(params.get('view'), VIEWS),
    calendarView: oneOf(params.get('calendarView'), CALENDAR_VIEWS),
  };
}

const DEFAULTS = parseVideosQuery(new URLSearchParams());

export function videosQueryString(query: VideosQuery): string {
  const params = new URLSearchParams();
  for (const key of Object.keys(DEFAULTS) as Array<keyof VideosQuery>) {
    const value = query[key];
    if (value !== undefined && value !== DEFAULTS[key]) params.set(key, value);
  }
  if (query.hasTitleSuggestion) params.set('hasTitleSuggestion', query.hasTitleSuggestion);
  if (query.duplicates) params.set('duplicates', query.duplicates);
  return params.toString();
}

export type VideoRowAction = 'edit' | 'view' | 'analytics' | 'copyLink' | 'schedule' | 'reschedule' | 'publishNow' | 'cancelSchedule' | 'retryUpload' | 'processAgain' | 'retryPublish' | 'appeal' | 'resubmit' | 'delete';

/**
 * Row actions in display order. The server still decides, per video. `uploadOn` is features.upload
 * for the channel: without it a failed upload offers no Upload again (hidden when off).
 */
export function rowActions(status: VideosStatus, role: StudioRole, isPublic = false, failure: 'upload' | 'publish' | null = null, appealUsed = false, uploadOn = true, held = false, recovery?: StudioProcessingFailure['recovery']): VideoRowAction[] {
  const edit: VideoRowAction[] = can(role, 'video.edit') ? ['edit'] : [];
  const schedule = can(role, 'video.schedule');
  const remove: VideoRowAction[] = can(role, 'video.delete') ? ['delete'] : [];
  switch (status) {
    case 'published':
      return [...edit, 'view', ...(can(role, 'analytics.view') ? ['analytics' as const] : []), 'copyLink', ...(schedule && !isPublic ? ['schedule' as const] : []), ...remove];
    case 'scheduled':
      // Waiting for its premiere (wiki E17): everything about its time is the premiere's
      return [...edit, ...(schedule && !held ? ['reschedule' as const, 'publishNow' as const, 'cancelSchedule' as const] : []), ...remove];
    case 'drafts':
      return [...edit, ...(schedule ? ['publishNow' as const, 'schedule' as const] : []), ...remove];
    case 'failed': {
      const retry: VideoRowAction[] = [];
      if (failure === 'publish' && schedule) retry.push('retryPublish');
      if (failure === 'upload' && can(role, 'video.upload')) {
        if (recovery === 'process_again') retry.push('processAgain');
        if (recovery === 'upload_again' && uploadOn) retry.push('retryUpload');
      }
      return [...retry, ...edit, ...remove];
    }
    case 'processing':
      return remove;
    // Pre-publication review (VR10): edit while it waits; once turned down, edit and check again, or appeal once
    case 'in_review':
      return [...edit, ...remove];
    case 'not_approved':
      return [...edit, ...(can(role, 'video.edit') ? ['resubmit' as const, ...(appealUsed ? [] : ['appeal' as const])] : []), ...remove];
    // Restore and Delete permanently live in Recently deleted's own rows. All and Needs attention are
    // not statuses of their own: VideosTab passes each row's studioStatus instead.
    case 'deleted':
    case 'all':
    case 'needs_attention':
      return [];
  }
}

/**
 * A video's title in the page's language: its version for that language when the creator wrote one,
 * otherwise the title as entered. An Arabic Studio page lists «تفسير سورة الكهف، الجزء الثالث», not
 * its English version.
 */
export function studioVideoTitle(video: { title: string; titleLocalized?: Partial<Record<string, string>> | null }, locale: string): string {
  return video.titleLocalized?.[locale]?.trim() || video.title;
}
