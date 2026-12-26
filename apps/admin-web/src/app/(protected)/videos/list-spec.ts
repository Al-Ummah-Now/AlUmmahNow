/**
 * The Videos list's URL parameters and saved views, shared by the server page
 * (first page, cache hydration) and the client list.
 */
import { ADMIN_VIDEO_SORTS, ADMIN_VIDEO_STATUSES } from '@al-ummah/shared-types';
import { PAGE_SIZE_VALUES } from '@/lib/list/page-size';
import type { ListSpec, SavedView } from '@/lib/list/params';

export const VIDEO_RESOURCE = 'videos';

export const VIDEO_LIST_SPEC: ListSpec = {
  q: 'text',
  status: ADMIN_VIDEO_STATUSES,
  visibility: ['public', 'private'],
  hidden: ['yes', 'no'],
  reported: ['yes'],
  channelId: 'text',
  ownerId: 'text',
  noChannel: ['1'],
  createdFrom: 'date',
  createdTo: 'date',
  sort: ADMIN_VIDEO_SORTS,
  page: 'page',
  pageSize: PAGE_SIZE_VALUES,
};

export const VIDEO_VIEWS: readonly SavedView[] = [
  { id: 'all', params: {} },
  { id: 'processing', params: { status: 'processing' } },
  { id: 'failed', params: { status: 'failed' } },
  { id: 'reported', params: { reported: 'yes' } },
  { id: 'private', params: { visibility: 'private' } },
];
