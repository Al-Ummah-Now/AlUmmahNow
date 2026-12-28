'use server';

/**
 * Server actions for platform content management (channels, videos, comments,
 * playlists, community posts and videos users), over admin-api /api/content/*.
 * Reads throw (the pages show an error); changes return an ActionResult so the
 * client can show what went wrong.
 */
import type { AdminCollaboration, AdminCollaborationPage, ChannelDesignAdminView, ChannelDesignReset } from '@al-ummah/shared-types';
import type { ActionResult } from './errors';
import { fetchAdmin, toResult } from './request';
import type { AdminChannelMoveOffer, AdminUsersPage, RetryFailedProgress } from '@al-ummah/shared-types';
import type {
  AdminChannelRow,
  AdminChannelTeamView,
  AdminCommentRow,
  AdminContentPermission,
  AdminDeletionKind,
  AdminDeletionPage,
  AdminPage,
  AdminPlaylistRow,
  AdminPostRow,
  AdminUserSearchItem,
  AdminVideoRow,
  ChannelDetailView,
  ChannelMemberRole,
  ContentAuditEntry,
  AdminJob,
  CursorPage,
  JobCounts,
  WatchdogRun,
  JobResult,
  ListParams,
  UserDetailView,
  VideoDetailView,
} from './content-types';

const BASE = '/api/content';
const enc = encodeURIComponent;

function withQuery(path: string, params: ListParams = {}): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') search.set(key, String(value));
  }
  const query = search.toString();
  return `${BASE}${path}${query ? `?${query}` : ''}`;
}

const reasonBody = (reason?: string) => ({ reason: reason?.trim() || undefined });
const json = (method: string, body?: unknown): RequestInit => ({ method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });

// Permissions and history

export async function getContentPermissions(): Promise<AdminContentPermission[]> {
  return (await fetchAdmin<{ permissions: AdminContentPermission[] }>(`${BASE}/permissions`)).permissions;
}

export async function getContentAudit(limit = 20): Promise<ContentAuditEntry[]> {
  return (await fetchAdmin<{ entries: ContentAuditEntry[] }>(withQuery('/audit', { limit }))).entries;
}

// Channels

export async function listChannels(params: ListParams): Promise<AdminPage<AdminChannelRow>> {
  return fetchAdmin(withQuery('/channels', params));
}

export async function getChannel(id: string): Promise<ChannelDetailView> {
  return fetchAdmin(`${BASE}/channels/${enc(id)}`);
}

/** One grant or removal of the scholar label (admin-only audit, wiki Epic 21 E21-D4). */
export interface ChannelLabelEvent {
  id: string;
  verified: boolean;
  kind: 'scholar' | 'institution' | null;
  note: string | null;
  actorId: string;
  createdAt: string;
}

/** The scholar label's audit history, newest first (at most 50). */
export async function getChannelLabelHistory(id: string): Promise<ChannelLabelEvent[]> {
  const state = await fetchAdmin<{ history?: ChannelLabelEvent[] }>(`/api/channels/${enc(id)}/verification`);
  return state?.history ?? [];
}

export async function updateChannel(
  id: string,
  edit: {
    name?: string;
    nameLocalized?: { en?: string; ar?: string };
    handle?: string;
    description?: string;
    descriptionLocalized?: { en?: string; ar?: string };
  },
): Promise<ActionResult<unknown>> {
  return toResult(() => fetchAdmin(`${BASE}/channels/${enc(id)}`, json('PATCH', edit)));
}

export async function uploadChannelImage(id: string, kind: 'avatar' | 'cover', form: FormData): Promise<ActionResult<unknown>> {
  return toResult(() => fetchAdmin(`${BASE}/channels/${enc(id)}/images/${kind}`, { method: 'POST', body: form }));
}

/** Admin handle tools (wiki AUN-CHANNEL-CLAIM §4), super admins only: take an official handle back, or release the handle. */
export async function takeOfficialHandle(id: string, handle: string, reason: string): Promise<ActionResult<{ handle: string; previousHandle: string | null; tookFrom: string | null; holderHandle: string | null; holderPreviousHandle?: string | null }>> {
  return toResult(() => fetchAdmin<{ handle: string; previousHandle: string | null; tookFrom: string | null; holderHandle: string | null; holderPreviousHandle?: string | null }>(`${BASE}/channels/${enc(id)}/handle/take`, json('POST', { handle, reason })));
}

export async function releaseChannelHandle(id: string, reason: string): Promise<ActionResult<{ handle: string; previousHandle: string | null }>> {
  return toResult(() => fetchAdmin<{ handle: string; previousHandle: string | null }>(`${BASE}/channels/${enc(id)}/handle/release`, json('POST', { reason })));
}

/** The owner's open offer to hand the channel to one of its admins (wiki AUN-CHANNEL-CLAIM §5); super admins only. */
export async function getChannelMoveOffers(id: string): Promise<AdminChannelMoveOffer[]> {
  return (await fetchAdmin<{ offers: AdminChannelMoveOffer[] }>(`${BASE}/channels/${enc(id)}/move-offers`)).offers;
}

/** Stops the offer; both people are told, the reason goes to the audit log. */
export async function stopChannelMoveOffer(id: string, offerId: string, reason: string): Promise<ActionResult<unknown>> {
  return toResult(() => fetchAdmin(`${BASE}/channels/${enc(id)}/move-offers/${enc(offerId)}/stop`, json('POST', { reason })));
}

/** Verification reuses the existing channel verification endpoint (its own audit log). */
/** Grants or removes the scholar label (wiki Epic 21, E21-D4): a reason is required, and a grant names its kind. */
export async function setChannelVerified(id: string, verified: boolean, reason: string, kind?: 'scholar' | 'institution'): Promise<ActionResult<unknown>> {
  return toResult(() => fetchAdmin(`/api/channels/${enc(id)}/verification`, json('PUT', { verified, reason, ...(verified && kind ? { kind } : {}) })));
}

export async function suspendChannel(id: string, reason: string): Promise<ActionResult<JobResult>> {
  return toResult(() => fetchAdmin<JobResult>(`${BASE}/channels/${enc(id)}/suspend`, json('POST', { reason: reason || undefined })));
}

/** The channel's design (wiki AUN-CHANNEL-DESIGN §14.4): what is published, its history and the last publish job */
export async function getChannelDesign(id: string): Promise<ChannelDesignAdminView> {
  return fetchAdmin<ChannelDesignAdminView>(`${BASE}/channels/${enc(id)}/design`);
}

/** Back to the platform default, with a reason the owner sees; the draft and history stay */
export async function resetChannelDesign(id: string, reason: string): Promise<ActionResult<{ reset: ChannelDesignReset | null }>> {
  return toResult(() => fetchAdmin<{ reset: ChannelDesignReset | null }>(`${BASE}/channels/${enc(id)}/design/reset`, json('POST', { reason })));
}

export async function unsuspendChannel(id: string): Promise<ActionResult<JobResult>> {
  return toResult(() => fetchAdmin<JobResult>(`${BASE}/channels/${enc(id)}/unsuspend`, json('POST')));
}

/** What a channel move keeps (wiki AUN-CHANNEL-CLAIM §3.4); each is off unless the admin ticks it. The verification badge always stays with the channel (CC-D8). */
export interface TransferOptions {
  keepPreviousOwnerAsAdmin: boolean;
  keepContactEmail: boolean;
  /** The official handle ticked to go to an account that isn't on the site team (§3.5) */
  officialHandle: string | null;
}

export async function transferChannel(id: string, newOwnerId: string, reason: string, options: TransferOptions): Promise<ActionResult<JobResult>> {
  return toResult(() => fetchAdmin<JobResult>(`${BASE}/channels/${enc(id)}/transfer`, json('POST', { newOwnerId, reason, ...options })));
}

/**
 * The transfer's new-owner picker: users matching an email, name, @handle or
 * id, without the current owner, each with their channel count and role on
 * this channel. Super admins only (admin-api checks channels:transfer).
 */
export async function searchTransferCandidates(channelId: string, q: string, exclude: string[]): Promise<ActionResult<{ items: AdminUserSearchItem[] }>> {
  const query = new URLSearchParams({ q, channelId });
  if (exclude.length) query.set('exclude', exclude.join(','));
  return toResult(() => fetchAdmin<{ items: AdminUserSearchItem[] }>(`${BASE}/users/search?${query}`));
}

export async function getChannelTeam(channelId: string): Promise<AdminChannelTeamView> {
  return fetchAdmin<AdminChannelTeamView>(`${BASE}/channels/${enc(channelId)}/team`);
}

export async function searchChannelTeamCandidates(channelId: string, q: string, exclude: string[]): Promise<ActionResult<{ items: AdminUserSearchItem[] }>> {
  const query = new URLSearchParams({ q });
  if (exclude.length) query.set('exclude', exclude.join(','));
  return toResult(() => fetchAdmin<{ items: AdminUserSearchItem[] }>(`${BASE}/channels/${enc(channelId)}/team/candidates?${query}`));
}

export async function addChannelMember(channelId: string, userId: string, role: ChannelMemberRole): Promise<ActionResult<AdminChannelTeamView>> {
  return toResult(() => fetchAdmin<AdminChannelTeamView>(`${BASE}/channels/${enc(channelId)}/team/members`, json('POST', { userId, role })));
}

export async function updateChannelMemberRole(channelId: string, userId: string, role: ChannelMemberRole): Promise<ActionResult<AdminChannelTeamView>> {
  return toResult(() => fetchAdmin<AdminChannelTeamView>(`${BASE}/channels/${enc(channelId)}/team/members/${enc(userId)}`, json('PUT', { role })));
}

export async function removeChannelMember(channelId: string, userId: string): Promise<ActionResult<AdminChannelTeamView>> {
  return toResult(() => fetchAdmin<AdminChannelTeamView>(`${BASE}/channels/${enc(channelId)}/team/members/${enc(userId)}`, json('DELETE')));
}

export async function cancelChannelTeamInvite(channelId: string, inviteId: string): Promise<ActionResult<AdminChannelTeamView>> {
  return toResult(() => fetchAdmin<AdminChannelTeamView>(`${BASE}/channels/${enc(channelId)}/team/invites/${enc(inviteId)}`, json('DELETE')));
}

/** One job's current state, for following an action's job from the page that started it. */
export async function readJob(id: string): Promise<ActionResult<AdminJob>> {
  return toResult(() => fetchAdmin<AdminJob>(`${BASE}/jobs/${enc(id)}`));
}

/** Soft delete (restorable for 30 days under Recently deleted). */
export async function deleteChannel(id: string, reason?: string): Promise<ActionResult<JobResult>> {
  return toResult(() => fetchAdmin<JobResult>(`${BASE}/channels/${enc(id)}`, json('DELETE', reasonBody(reason))));
}

// Videos

export async function listVideos(params: ListParams): Promise<AdminPage<AdminVideoRow>> {
  return fetchAdmin(withQuery('/videos', params));
}

export async function getVideo(id: string): Promise<VideoDetailView> {
  return fetchAdmin(`${BASE}/videos/${enc(id)}`);
}

export async function updateVideo(
  id: string,
  edit: {
    title?: string;
    titleLocalized?: { en?: string; ar?: string };
    description?: string;
    descriptionLocalized?: { en?: string; ar?: string };
    isPublic?: boolean;
  },
): Promise<ActionResult<unknown>> {
  return toResult(() => fetchAdmin(`${BASE}/videos/${enc(id)}`, json('PATCH', edit)));
}

export async function uploadVideoThumbnail(id: string, form: FormData): Promise<ActionResult<unknown>> {
  return toResult(() => fetchAdmin(`${BASE}/videos/${enc(id)}/thumbnail`, { method: 'POST', body: form }));
}

export async function moveVideo(id: string, channelId: string): Promise<ActionResult<JobResult>> {
  return toResult(() => fetchAdmin<JobResult>(`${BASE}/videos/${enc(id)}/move`, json('POST', { channelId })));
}

export async function videoAction(id: string, action: 'unpublish' | 'republish' | 'reprocess'): Promise<ActionResult<unknown>> {
  return toResult(() => fetchAdmin(`${BASE}/videos/${enc(id)}/${action}`, json('POST')));
}

/** Soft delete (restorable for 30 days under Recently deleted). */
export async function deleteVideo(id: string, reason?: string): Promise<ActionResult<unknown>> {
  return toResult(() => fetchAdmin(`${BASE}/videos/${enc(id)}`, json('DELETE', reasonBody(reason))));
}

// Collaborations: the channels named on a video, and a channel's own (docs/features/collaborations.md)

export async function getCollaborations(of: 'videos' | 'channels', id: string, cursor?: string): Promise<AdminCollaborationPage> {
  return fetchAdmin(withQuery(`/${of}/${enc(id)}/collaborations`, { cursor }));
}

/** The next page, for the card's Load more. */
export async function moreCollaborations(of: 'videos' | 'channels', id: string, cursor: string): Promise<ActionResult<AdminCollaborationPage>> {
  return toResult(() => getCollaborations(of, id, cursor));
}

/** With a reason: takes the channel's name off. Without one: cancels an invitation nobody answered. Both channels are told. */
export async function endCollaboration(item: { kind: AdminCollaboration['item']['kind']; id: string }, collaborationId: string, reason?: string): Promise<ActionResult<AdminCollaboration>> {
  const base = item.kind === 'stream' ? 'live/streams' : 'videos';
  return toResult(() => fetchAdmin<AdminCollaboration>(`${BASE}/${base}/${enc(item.id)}/collaborations/${enc(collaborationId)}/remove`, json('POST', reasonBody(reason))));
}

// Comments, playlists, community posts

export async function listComments(params: ListParams): Promise<AdminPage<AdminCommentRow>> {
  return fetchAdmin(withQuery('/comments', params));
}

export async function deleteComment(videoId: string, commentId: string, reason?: string): Promise<ActionResult<unknown>> {
  return toResult(() => fetchAdmin(`${BASE}/videos/${enc(videoId)}/comments/${enc(commentId)}`, json('DELETE', reasonBody(reason))));
}

export async function listPlaylists(params: ListParams): Promise<CursorPage<AdminPlaylistRow>> {
  return fetchAdmin(withQuery('/playlists', params));
}

export async function deletePlaylist(id: string, reason?: string): Promise<ActionResult<unknown>> {
  return toResult(() => fetchAdmin(`${BASE}/playlists/${enc(id)}`, json('DELETE', reasonBody(reason))));
}

export async function listPosts(params: ListParams): Promise<CursorPage<AdminPostRow>> {
  return fetchAdmin(withQuery('/posts', params));
}

export async function deletePost(channelId: string, postId: string, reason?: string): Promise<ActionResult<unknown>> {
  return toResult(() => fetchAdmin(`${BASE}/posts/${enc(channelId)}/${enc(postId)}`, json('DELETE', reasonBody(reason))));
}

// Users (videos profiles; never the Auth account)

export async function listUsers(params: ListParams): Promise<AdminUsersPage> {
  return fetchAdmin(withQuery('/users', params));
}

export async function getUser(id: string): Promise<UserDetailView> {
  return fetchAdmin(`${BASE}/users/${enc(id)}`);
}

export async function updateUser(id: string, edit: { displayName?: string; userName?: string; bio?: string }): Promise<ActionResult<unknown>> {
  return toResult(() => fetchAdmin(`${BASE}/users/${enc(id)}`, json('PATCH', edit)));
}

export async function banUser(id: string, reason: string): Promise<ActionResult<JobResult>> {
  return toResult(() => fetchAdmin<JobResult>(`${BASE}/users/${enc(id)}/ban`, json('POST', { reason: reason || undefined })));
}

export async function unbanUser(id: string): Promise<ActionResult<JobResult>> {
  return toResult(() => fetchAdmin<JobResult>(`${BASE}/users/${enc(id)}/unban`, json('POST')));
}

/** Soft-deletes the user's videos data (hidden now, erased by the 30-day cleanup); the ban, if any, is kept. */
export async function deleteUserData(id: string, reason?: string): Promise<ActionResult<JobResult>> {
  return toResult(() => fetchAdmin<JobResult>(`${BASE}/users/${enc(id)}/delete-data`, json('POST', reasonBody(reason))));
}

// Recently deleted (soft deletes: restorable for 30 days, then purged by the cleanup)

export async function listDeletions(params: { kind?: AdminDeletionKind; cursor?: string; pageSize?: number }): Promise<AdminDeletionPage> {
  return fetchAdmin(withQuery('/deletions', params as ListParams));
}

export async function restoreDeletion(kind: AdminDeletionKind, id: string): Promise<ActionResult<unknown>> {
  return toResult(() => fetchAdmin(`${BASE}/deletions/${enc(kind)}/${enc(id)}/restore`, json('POST', {})));
}

/** "Delete permanently now": queues it for the next cleanup run (still restorable until then). */
export async function requestPermanentDeletion(kind: AdminDeletionKind, id: string): Promise<ActionResult<unknown>> {
  return toResult(() => fetchAdmin(`${BASE}/deletions/${enc(kind)}/${enc(id)}/purge`, json('POST', {})));
}

// Admin jobs (heavy actions run from a queue; failed ones wait here for Retry)

export async function listJobs(params: ListParams): Promise<AdminJob[]> {
  return (await listJobsPage(params)).items;
}

/** A page of admin jobs, newest first, and the cursor of the next (null on the last). */
export async function listJobsPage(params: ListParams): Promise<{ items: AdminJob[]; nextCursor: string | null }> {
  const page = await fetchAdmin<{ items: AdminJob[]; nextCursor?: string | null }>(withQuery('/jobs', params));
  return { items: page.items, nextCursor: page.nextCursor ?? null };
}

export async function getJob(id: string): Promise<AdminJob> {
  return fetchAdmin(`${BASE}/jobs/${enc(id)}`);
}

export async function getJobCounts(): Promise<JobCounts> {
  return fetchAdmin(`${BASE}/jobs/counts`);
}

/** The stalled-job watchdog's last run (super admins), null before its first. */
export async function getJobsWatchdog(): Promise<{ last: WatchdogRun | null }> {
  return fetchAdmin(`${BASE}/jobs/watchdog`);
}

/** Runs the stalled-job watchdog now (super admins; audited): its result. */
export async function runJobsWatchdog(): Promise<ActionResult<{ last: WatchdogRun }>> {
  return toResult(() => fetchAdmin<{ last: WatchdogRun }>(`${BASE}/jobs/watchdog`, json('POST')));
}

export async function retryJob(id: string): Promise<ActionResult<AdminJob>> {
  return toResult(() => fetchAdmin<AdminJob>(`${BASE}/jobs/${enc(id)}/retry`, json('POST')));
}

/** The Failed view's filters a "Retry all failed" keeps to: a job kind and one target. */
export interface RetryFailedFilterInput {
  kind?: string;
  targetKind?: string;
  targetId?: string;
}

/** How many failed jobs "Retry all failed" would queue again for this filter (only kinds this admin may retry). */
export async function countRetryableFailed(filter: RetryFailedFilterInput): Promise<ActionResult<{ count: number }>> {
  return toResult(() => fetchAdmin<{ count: number }>(withQuery('/jobs/retry-failed/count', { ...filter })));
}

/**
 * Queues one "Retry all failed" admin job. `requestId` is made when the dialog opens: sending it again (a double
 * click, a resent request) returns the run it already started.
 */
export async function startRetryFailed(requestId: string, filter: RetryFailedFilterInput): Promise<ActionResult<AdminJob>> {
  return toResult(() => fetchAdmin<AdminJob>(`${BASE}/jobs/retry-failed`, json('POST', { requestId, ...filter })));
}

/** Where a "Retry all failed" run is: the jobs it queued, and how many of them are done or failed again. */
export async function getRetryFailedProgress(id: string): Promise<ActionResult<RetryFailedProgress>> {
  return toResult(() => fetchAdmin<RetryFailedProgress>(`${BASE}/jobs/retry-failed/${enc(id)}`));
}

/** Stops a job that has not finished (a running step finishes first); Retry starts it again. */
export async function cancelJob(id: string): Promise<ActionResult<AdminJob>> {
  return toResult(() => fetchAdmin<AdminJob>(`${BASE}/jobs/${enc(id)}/cancel`, json('POST')));
}
