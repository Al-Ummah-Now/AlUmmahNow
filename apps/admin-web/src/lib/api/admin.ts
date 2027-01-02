'use server';

import type { AiRow } from '@/lib/moderation/evidence';
import type { QafLimits, QafSettings, AdminJob, AdminJobStatus, AdminUploadsPage, AdminVideoMedia, AiFeedbackView, AiMissedCategory, AiQueuePage, AiQueueSummary, BackfillItem, BackfillItemState, BackfillOverview, BackfillRun, BackfillScope, BackfillSettings, BunnyLibrarySummary, BunnyRemoval, ErrorStatus, HdrCheckRun, LegacyRestorePlan, LongVideos, LongVideosView, Mp4MissingRun, MediaHealthSnapshot, MediaOverride, MediaSettings, OriginalsRetentionView, ReportRestoreResult, ReportStats, TranscodeLimitView, TroubleshootLogs, TroubleshootTokenView, ThumbnailChoicesStatus, VideoFailure, PlaybackFailureRecord, PlaybackFailureSplit } from '@al-ummah/shared-types';
import { VIDEO_FAILURES_MAX } from '@al-ummah/shared-types';
import { AdminApiError, type ActionResult } from './errors';
import { fetchAdmin, requestAdmin, navigateForPasskey } from './request';
import { rememberRetention } from '@/lib/retention-params';
import type { ReportDetail, TranscodeTroubleshoot, TroubleshootTokenTest } from './types';
import type {
  ListReportsParams,
  ListReportsResponse,
  TakeActionParams,
  ActionResponse,
  IndexStats,
  AiQueueQuery,
  AiSignalDetail,
  AiConfigView,
  AiConfigPatch,
  AiUsageView,
  ContactCounts,
  ContactListResponse,
  ContactMessage,
  ContactNote,
  ContactStatus,
  ContactBulkChange,
  ContactBulkResult,
  ContactStaffItem,
  ProcessingErrorsResponse,
  IndexRebuildKind,
  IndexRebuildState,
  ProcessingVideosResponse,
  ProcessingCounts,
  ProcessingRetryResult,
  ThumbnailRun,
  SyncResponse,
  ContactMailKind,
  ReaperMode,
  ReaperSweep,
  StaleUploadActionResult,
  StaleUploadsResponse,
  CategorySuggestionList,
  CategorySuggestionStats,
  CategoryBulkResult,
  CategoryBackfillPage,
  CategorizeConfigView,
  FlaggedVideoList,
  VideoFormatRunView,
  MediaProvidersView,
  MediaJob,
  MediaLive,
  QoeLiveData,
  MediaSummary,
} from './types';
import type { ErrorCounts, ErrorFacets, ErrorGroup, ErrorGroupDetail, ErrorGroupList, NeedsActionCauseList, NeedsActionItem } from './error-groups-types';

export async function listReports(params?: ListReportsParams): Promise<ListReportsResponse> {
  const searchParams = new URLSearchParams();
  if (params?.status) searchParams.set('status', params.status);
  if (params?.entity_type) searchParams.set('entity_type', params.entity_type);
  if (params?.reason) searchParams.set('reason', params.reason);
  if (params?.entity_id) searchParams.set('entity_id', params.entity_id);
  if (params?.reporter_id) searchParams.set('reporter_id', params.reporter_id);
  if (params?.limit) searchParams.set('limit', String(params.limit));
  if (params?.offset) searchParams.set('offset', String(params.offset));

  const query = searchParams.toString();
  return fetchAdmin<ListReportsResponse>(`/api/moderation/reports${query ? `?${query}` : ''}`);
}

export async function getReport(reportId: string): Promise<ReportDetail> {
  return fetchAdmin<ReportDetail>(`/api/moderation/reports/${encodeURIComponent(reportId)}`);
}

/**
 * Server action used by the report page. Returns a result object instead of
 * throwing, because production builds redact server-action error messages.
 */
export async function takeAction(reportId: string, params: TakeActionParams): Promise<ActionResult<ActionResponse>> {
  try {
    const data = await fetchAdmin<ActionResponse>(`/api/moderation/reports/${encodeURIComponent(reportId)}/action`, {
      method: 'POST',
      body: JSON.stringify(params),
    });
    return { ok: true, data };
  } catch (error) {
    await navigateForPasskey(error);
    if (error instanceof AdminApiError) {
      return { ok: false, status: error.status, error: error.message, ...(error.code ? { code: error.code } : {}) };
    }
    return { ok: false, status: 500, error: error instanceof Error ? error.message : 'Unknown error' };
  }
}

/** Marks an open report as under review, or puts it back to pending (#2015). */
export async function setReportReview(reportId: string, reviewing: boolean): Promise<ActionResult<{ report: Report }>> {
  return mutate(`/api/moderation/reports/${encodeURIComponent(reportId)}/review`, 'POST', { reviewing });
}

/** Shows a reported comment again that moderation hid; `waiting`: its channel still has to approve it. */
export async function restoreReportedComment(commentId: string): Promise<ActionResult<ReportRestoreResult>> {
  return mutate(`/api/moderation/queue/items/comment/${encodeURIComponent(commentId)}/restore`, 'POST', {});
}

export async function getStats(): Promise<ReportStats> {
  return fetchAdmin<ReportStats>('/api/moderation/reports/stats');
}

export async function getIndexStatus(): Promise<IndexStats> {
  const body = await requestAdmin('/api/indices?operation=status');
  const stats = body.stats as IndexStats | undefined;
  return stats ?? { indices: [], totalVideos: 0 };
}

// ---------- AI moderation (Epic 28) ----------

/** One tab of what the AI checked (docs/admin/QUEUES.md). */
export async function listAiQueue(query: AiQueueQuery): Promise<Omit<AiQueuePage, 'items'> & { items: AiRow[] }> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== '') params.set(key, String(value));
  }
  return fetchAdmin<AiQueuePage>(`/api/moderation/ai/queue?${params}`);
}

export async function getAiSummary(): Promise<AiQueueSummary> {
  return fetchAdmin<AiQueueSummary>('/api/moderation/ai/summary');
}

export async function getAiSignal(id: string): Promise<AiSignalDetail> {
  return fetchAdmin<AiSignalDetail>(`/api/moderation/ai/signals/${encodeURIComponent(id)}`);
}

async function mutate<T>(endpoint: string, method: string, body: unknown): Promise<ActionResult<T>> {
  try {
    const data = await fetchAdmin<T>(endpoint, { method, body: JSON.stringify(body) });
    return { ok: true, data };
  } catch (error) {
    await navigateForPasskey(error);
    if (error instanceof AdminApiError) return { ok: false, status: error.status, error: error.message, ...(error.code ? { code: error.code } : {}), ...(error.problems ? { problems: error.problems } : {}) };
    return { ok: false, status: 500, error: error instanceof Error ? error.message : 'Unknown error' };
  }
}

/** Whether the AI is right; `restore` also shows the item again (with `disagree`), in one step. */
/** `null` takes the answer back; `stays` then says how the text is left when an answer or an action had changed that. */
export async function reviewAiSignal(id: string, verdict: 'agree' | 'disagree' | null, note?: string, restore?: boolean): Promise<ActionResult<{ stays?: 'shown' | 'hidden' | null }>> {
  return mutate(`/api/moderation/ai/signals/${encodeURIComponent(id)}/review`, 'POST', { verdict, ...(restore ? { restore } : {}), ...(note ? { note } : {}) });
}

export interface AiAnswered {
  signals: Array<{ id: string; verdict: 'agree' | 'disagree' | null }>;
  /** Left alone, each with why */
  skipped: Array<{ id: string; reason: string }>;
}

/** Answers several at once, only those without an answer; null takes back the answers of these. */
export async function answerAiSignals(signals: string[], verdict: 'agree' | 'disagree' | null): Promise<ActionResult<AiAnswered>> {
  return mutate('/api/moderation/ai/answers', 'PUT', { signals, verdict });
}

export interface AiOutdatedRun {
  /** In this run: 500 at most */
  found: number;
  closed: number;
  more: boolean;
}

/** Closes flags on texts that were edited and checked again since, one run of them; `apply` false only counts. Admins. */
export async function closeAiOutdated(apply: boolean): Promise<ActionResult<AiOutdatedRun>> {
  return mutate('/api/moderation/ai/close-outdated', 'POST', { apply });
}

/** What the AI missed in a text it let through; null takes it back. */
export async function markAiMissed(id: string, category: AiMissedCategory | null, note?: string): Promise<ActionResult<unknown>> {
  return mutate(`/api/moderation/ai/signals/${encodeURIComponent(id)}/missed`, 'POST', { category, ...(note ? { note } : {}) });
}

/** How often the AI is right, and the limits the answers suggest. */
export async function getAiFeedback(): Promise<AiFeedbackView> {
  return fetchAdmin<AiFeedbackView>('/api/moderation/ai/feedback');
}

export async function setAiSignalVisibility(id: string, hidden: boolean, reason?: string): Promise<ActionResult<unknown>> {
  return mutate(`/api/moderation/ai/signals/${encodeURIComponent(id)}/visibility`, 'POST', { hidden, ...(reason ? { reason } : {}) });
}

export async function getThumbnailChoicesStatus(id: string): Promise<ThumbnailChoicesStatus> {
  return fetchAdmin(`/api/processing/thumbnail-choices/videos/${encodeURIComponent(id)}`);
}

export async function generateThumbnailChoices(id?: string): Promise<ActionResult<ThumbnailChoicesStatus>> {
  const target = id ? `videos/${encodeURIComponent(id)}` : 'bulk';
  return mutate(`/api/processing/thumbnail-choices/${target}`, 'POST', {});
}

export async function getAiConfig(): Promise<AiConfigView> {
  return fetchAdmin<AiConfigView>('/api/moderation/ai/config');
}

export async function updateAiConfig(patch: AiConfigPatch): Promise<ActionResult<AiConfigView>> {
  return mutate<AiConfigView>('/api/moderation/ai/config', 'PUT', patch);
}

export async function getAiUsage(days = 30): Promise<AiUsageView> {
  return fetchAdmin<AiUsageView>(`/api/moderation/ai/usage?days=${days}`);
}

// ---------- Site settings ----------

export interface SiteThemeState {
  /** A built-in id or a theme package id */
  theme: string;
  /** The published version of a theme package; null for a built-in */
  version: string | null;
  isDefault: boolean;
  updatedBy: string | null;
  updatedAt: string | null;
}

export async function getSiteThemeState(): Promise<SiteThemeState> {
  return (await requestAdmin('/api/site-settings/theme')).result as SiteThemeState;
}

export interface SiteThemeChange {
  id: string;
  oldValue: string | null;
  newValue: string;
  actorId: string;
  createdAt: string;
}

/** The audit log of theme changes, newest first. */
export async function getSiteThemeHistory(limit = 10): Promise<SiteThemeChange[]> {
  return ((await requestAdmin(`/api/site-settings/theme/history?limit=${limit}`)).result as { entries: SiteThemeChange[] }).entries;
}

/** A built-in theme by id, or a published theme package with its version. */
export async function setSiteTheme(theme: string, version?: string | null): Promise<SiteThemeState> {
  return (await requestAdmin('/api/site-settings/theme', { method: 'PUT', body: JSON.stringify(version ? { theme, version } : { theme }) })).result as SiteThemeState;
}

// ---------- Theme packages (the theme builder) ----------

export interface ThemeListItem {
  id: string;
  name: { en: string; ar: string };
  builtIn: boolean;
  kind: string;
  basedOn: string | null;
  latestVersion: string | null;
  draftUpdatedAt: string | null;
  versions: { version: string; publishedAt?: string; publishedBy?: string; size?: number }[];
  active: boolean;
  activeVersion?: string | null;
}

export async function listThemes(): Promise<{ active: { id: string; version: string | null }; themes: ThemeListItem[] }> {
  const result = (await requestAdmin('/api/themes')).result as { active?: { id: string; version: string | null }; themes?: unknown } | undefined;
  if (!result || !Array.isArray(result.themes)) {
    throw new AdminApiError('Invalid themes response', 502);
  }
  return result as { active: { id: string; version: string | null }; themes: ThemeListItem[] };
}

export interface ThemeDetail {
  id: string;
  theme: Record<string, unknown> | null;
  assets: { path: string; size: number }[];
  validation: { ok: boolean; errors: { path: string; message: string }[]; warnings: { path: string; message: string }[] } | null;
  versions: { version: string; published_at: string; published_by: string; size_bytes: number }[];
  latestVersion: string | null;
  active: boolean;
  activeVersion: string | null;
}

export async function getThemeDetail(id: string): Promise<ThemeDetail> {
  return (await requestAdmin(`/api/themes/${encodeURIComponent(id)}`)).result as ThemeDetail;
}

// ---------- Contact us inbox ----------

export interface ContactFilters {
  status?: string;
  topic?: string;
  from?: string;
  to?: string;
  q?: string;
  assignee?: string;
  read?: 'unread' | 'read';
  limit?: number;
  offset?: number;
}

export async function listContactMessages(filters: ContactFilters = {}): Promise<ContactListResponse> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined && value !== '') params.set(key, String(value));
  }
  const query = params.toString();
  return fetchAdmin<ContactListResponse>(`/api/contact/messages${query ? `?${query}` : ''}`);
}

export async function getContactCounts(): Promise<ContactCounts> {
  return fetchAdmin<ContactCounts>('/api/contact/counts');
}

export async function getContactMessage(id: string): Promise<{ message: ContactMessage; notes: ContactNote[] }> {
  return fetchAdmin<{ message: ContactMessage; notes: ContactNote[] }>(`/api/contact/messages/${encodeURIComponent(id)}`);
}

/** Status, read/unread and/or assignee ("me", an admin's id from the roster, or null to unassign). */
export async function updateContactMessage(
  id: string,
  patch: { status?: ContactStatus; read?: boolean; assignee?: string | null },
): Promise<ActionResult<{ message: ContactMessage }>> {
  return mutate(`/api/contact/messages/${encodeURIComponent(id)}`, 'PATCH', patch);
}

/** One change on many messages (the bulk bar); delete is soft (30 days, undo with restoreContactMessages). */
export async function bulkContactMessages(ids: string[], change: ContactBulkChange): Promise<ActionResult<ContactBulkResult>> {
  return mutate('/api/contact/messages/bulk', 'POST', { ids, ...change });
}

/** Undo of a delete: brings soft-deleted messages back. */
export async function restoreContactMessages(ids: string[]): Promise<ActionResult<ContactBulkResult>> {
  return mutate('/api/contact/messages/restore', 'POST', { ids });
}

/** Everyone a message can be assigned to (active Admins and Super Admins on the staff list), for the assignee picker. */
export async function searchContactStaff(q: string): Promise<{ items: ContactStaffItem[] }> {
  return fetchAdmin<{ items: ContactStaffItem[] }>(`/api/contact/staff?q=${encodeURIComponent(q)}&limit=100`);
}

export async function addContactNote(id: string, body: string): Promise<ActionResult<{ note: ContactNote }>> {
  return mutate(`/api/contact/messages/${encodeURIComponent(id)}/notes`, 'POST', { body });
}

/** locale: the reply email's one language, picked next to Send. */
export async function replyToContactMessage(id: string, body: string, locale?: 'en' | 'ar'): Promise<ActionResult<{ note: ContactNote; message: ContactMessage }>> {
  return mutate(`/api/contact/messages/${encodeURIComponent(id)}/reply`, 'POST', locale ? { body, locale } : { body });
}

/** Queue a failed email (support notification, acknowledgement or a reply) again. */
export async function retryContactDelivery(id: string, kind: ContactMailKind, noteId?: string): Promise<ActionResult<unknown>> {
  return mutate(`/api/contact/messages/${encodeURIComponent(id)}/retry`, 'POST', { kind, ...(noteId ? { noteId } : {}) });
}

/** Soft delete: the message moves to Recently deleted, restorable for 30 days. */
export async function deleteContactMessage(id: string, reason = ''): Promise<ActionResult<{ deleted: string }>> {
  try {
    const data = await fetchAdmin<{ deleted: string }>(`/api/contact/messages/${encodeURIComponent(id)}`, { method: 'DELETE', body: JSON.stringify({ reason }) });
    return { ok: true, data };
  } catch (error) {
    await navigateForPasskey(error);
    if (error instanceof AdminApiError) return { ok: false, status: error.status, error: error.message };
    return { ok: false, status: 500, error: error instanceof Error ? error.message : 'Unknown error' };
  }
}

// Upload processing health (admin-api /api/processing; videos:processing)

export async function listProcessingVideos(params: { status?: string; channelId?: string; offset?: number; limit?: number } = {}): Promise<ProcessingVideosResponse> {
  const query = new URLSearchParams();
  if (params.status) query.set('status', params.status);
  if (params.channelId) query.set('channelId', params.channelId);
  if (params.offset) query.set('offset', String(params.offset));
  if (params.limit) query.set('limit', String(params.limit));
  const suffix = query.size ? `?${query}` : '';
  return fetchAdmin<ProcessingVideosResponse>(`/api/processing/videos${suffix}`);
}

export async function getProcessingErrors(limit: number, deadLetterOffset: number): Promise<ProcessingErrorsResponse> {
  return fetchAdmin<ProcessingErrorsResponse>(`/api/processing/errors?limit=${limit}&deadLetterOffset=${deadLetterOffset}`);
}

/** dryRun (default) previews what a sync would change; apply queues each video's check. */
export async function syncProcessing(ids: string[], dryRun: boolean): Promise<ActionResult<SyncResponse>> {
  return mutate('/api/processing/sync', 'POST', { ids, dryRun });
}

/** Retry processing: each video's own path, one outcome per video (api-videos lib/processing/retry.ts). */
export async function retryProcessing(ids: string[]): Promise<ActionResult<{ results?: ProcessingRetryResult[] }>> {
  return mutate('/api/processing/retry', 'POST', { ids });
}

/** Retry every video in one filter, as a queued admin job. */
export async function retryAllProcessing(filter: string): Promise<ActionResult<{ job?: AdminJob }>> {
  return mutate('/api/processing/retry-all', 'POST', { filter });
}

/** Videos per filter and the failures of the last day (throws when unreadable; the page logs it and shows no counts). */
export async function getProcessingCounts(): Promise<ProcessingCounts> {
  return fetchAdmin<ProcessingCounts>('/api/processing/counts');
}

export async function markProcessingFailed(ids: string[], reason?: string): Promise<ActionResult<unknown>> {
  return mutate('/api/processing/mark-failed', 'POST', { ids, ...(reason ? { reason } : {}) });
}

// Delivery comparison: Bunny vs R2 (admin-api /api/media; media:manage; epic #687)

export async function getMediaSummary(days: number): Promise<MediaSummary> {
  return fetchAdmin<MediaSummary>(`/api/media/summary?days=${encodeURIComponent(String(days))}`);
}

/**
 * The live transcoder figures alone (the Delivery page polls them every 30 s).
 * A result, not a throw: production builds redact server-action errors.
 */
/**
 * Live playback quality per provider: the last 60 minutes and the plays now
 * (the Delivery page reads it when the live channel is down). A result, not a throw.
 */
export async function getMediaQoeLive(): Promise<ActionResult<QoeLiveData | null>> {
  try {
    const data = await fetchAdmin<QoeLiveData>('/api/media/qoe-live?minutes=60');
    return { ok: true, data: data ?? null };
  } catch (error) {
    await navigateForPasskey(error);
    if (error instanceof AdminApiError) return { ok: false, status: error.status, error: error.message };
    return { ok: false, status: 500, error: error instanceof Error ? error.message : 'Unknown error' };
  }
}

export async function getMediaLive(): Promise<ActionResult<MediaLive | null>> {
  try {
    const data = await fetchAdmin<{ live?: MediaLive }>('/api/media/summary?only=live');
    return { ok: true, data: data.live ?? null };
  } catch (error) {
    await navigateForPasskey(error);
    if (error instanceof AdminApiError) return { ok: false, status: error.status, error: error.message };
    return { ok: false, status: 500, error: error instanceof Error ? error.message : 'Unknown error' };
  }
}

/** Recent R2 transcodes; `ids`: the jobs of these videos (one per video), as Media › Processing joins them to its rows. */
export async function listMediaJobs(params: { status?: string; ids?: string[]; limit?: number; offset?: number } = {}): Promise<MediaJob[]> {
  return (await listMediaJobsPage(params)).items;
}

/** A page of transcode jobs, newest change first; `more` when another page follows. */
export async function listMediaJobsPage(params: { status?: string; ids?: string[]; limit?: number; offset?: number } = {}): Promise<{ items: MediaJob[]; more: boolean }> {
  const query = new URLSearchParams();
  if (params.status) query.set('status', params.status);
  if (params.ids?.length) query.set('ids', params.ids.join(','));
  if (params.limit) query.set('limit', String(params.limit));
  if (params.offset) query.set('offset', String(params.offset));
  const suffix = query.size ? `?${query}` : '';
  const res = await fetchAdmin<{ items: MediaJob[]; more?: boolean }>(`/api/media/jobs${suffix}`);
  return { items: res.items, more: res.more === true };
}

/** Transcode again (audited per video in admin-api): what happened to each. */
export async function retryMediaJobs(ids: string[], onlyFailed = false): Promise<ActionResult<{ results?: { videoId: string; queued: boolean; why?: string }[] }>> {
  return mutate('/api/media/retry', 'POST', { ids, ...(onlyFailed ? { onlyFailed } : {}) });
}

/** The latest HDR check (which published renditions still carry HDR colors), or null. A result, not a throw. */
export async function getHdrCheck(live = false): Promise<ActionResult<HdrCheckRun | null>> {
  const result = await readResult<{ run: HdrCheckRun | null }>(`/api/media/hdr-check${live ? '?live=1' : ''}`);
  return result.ok ? { ok: true, data: result.data?.run ?? null } : result;
}

/** Starts a check (read only; audited). `started: false` while one runs. */
export async function startHdrCheck(): Promise<ActionResult<{ started: boolean; run: HdrCheckRun }>> {
  return mutate('/api/media/hdr-check', 'POST', {});
}

/** The latest "Make missing MP4s" run with what became of its jobs, or null (super admins). A result, not a throw. */
export async function getMp4Missing(): Promise<ActionResult<Mp4MissingRun | null>> {
  const result = await readResult<{ run: Mp4MissingRun | null }>('/api/media/mp4-missing');
  return result.ok ? { ok: true, data: result.data?.run ?? null } : result;
}

/** Starts a run (audited); `started: false` with the run that is still going when pressed twice. */
export async function startMp4Missing(): Promise<ActionResult<{ started: boolean; run: Mp4MissingRun }>> {
  return mutate('/api/media/mp4-missing', 'POST', {});
}

// Transcode troubleshooting (admin-api /api/media/troubleshoot; media:manage, token changes super admin)

async function readResult<T>(endpoint: string): Promise<ActionResult<T>> {
  try {
    return { ok: true, data: await fetchAdmin<T>(endpoint) };
  } catch (error) {
    await navigateForPasskey(error);
    if (error instanceof AdminApiError) return { ok: false, status: error.status, error: error.message };
    return { ok: false, status: 500, error: error instanceof Error ? error.message : 'Unknown error' };
  }
}

/** Why these videos failed (admin-api /api/media/failures; media:manage). Ids without a failure are left out. */
export async function getVideoFailures(ids: string[]): Promise<ActionResult<{ items: VideoFailure[] }>> {
  // As many reads as it takes, one after another
  const items: VideoFailure[] = [];
  for (let i = 0; i < ids.length; i += VIDEO_FAILURES_MAX) {
    const result = await readResult<{ items: VideoFailure[] }>(`/api/media/failures?ids=${ids.slice(i, i + VIDEO_FAILURES_MAX).map(encodeURIComponent).join(',')}`);
    if (!result.ok) return result;
    items.push(...result.data.items);
  }
  return { ok: true, data: { items } };
}

/** Videos with playback failures in the last 30 days, real viewers first; bot-only ones are listed here only */
export async function getPlaybackFailureVideos(who: 'all' | 'viewer' | 'bot-only', page: { limit: number; offset: number }): Promise<ActionResult<{ items: { videoId: string; title: string | null; split: PlaybackFailureSplit; lastAt: string }[]; counts: { videos: number; viewerAny: number; botOnly: number }; at: string }>> {
  return readResult(`/api/media/playback-failures?${new URLSearchParams({ who, limit: String(page.limit), offset: String(page.offset) })}`);
}

/** One video's playback failures: who saw them and each attempt's request and response (newest 20, 30 days) */
export async function getPlaybackFailures(videoId: string): Promise<ActionResult<{ split: PlaybackFailureSplit; items: PlaybackFailureRecord[]; title?: string | null }>> {
  return readResult(`/api/media/playback-failures/${encodeURIComponent(videoId)}`);
}

/** Per-job view, container and queue status, and the token's state. A result, not a throw (the panel polls it). */
export async function getTranscodeTroubleshoot(video?: string | null): Promise<ActionResult<TranscodeTroubleshoot>> {
  return readResult<TranscodeTroubleshoot>(`/api/media/troubleshoot${video ? `?video=${encodeURIComponent(video)}` : ''}`);
}

/** Recent media Worker and transcoder container log lines; `q` is a video or job id (checked again server-side). */
export async function getTranscodeLogs(params: { q?: string; hours: number; source: 'all' | 'worker' | 'container' }): Promise<ActionResult<TroubleshootLogs>> {
  const query = new URLSearchParams({ hours: String(params.hours), source: params.source });
  if (params.q) query.set('q', params.q);
  return readResult<TroubleshootLogs>(`/api/media/troubleshoot/logs?${query}`);
}

/** Concurrent R2 transcodes range: the setting, what is enforced, the ceiling, the cost of a slot (moderators read it too). */
export async function getTranscodeLimit(): Promise<ActionResult<TranscodeLimitView>> {
  return readResult<TranscodeLimitView>('/api/media/transcode-limit');
}

/** Change the range (admins; audited). `undo` marks the Undo of the previous change. */
export async function setTranscodeLimit(range: { min: number; max: number }, undo = false): Promise<ActionResult<TranscodeLimitView>> {
  return mutate('/api/media/transcode-limit', 'PUT', { min: range.min, max: range.max, ...(undo ? { undo: true } : {}) });
}

/** Long videos on several machines: the switch and the most machines one video may have. */
export async function getLongVideos(): Promise<ActionResult<LongVideosView>> {
  return readResult<LongVideosView>('/api/media/long-videos');
}

/** Change it (admins; audited). `undo` marks the Undo of the previous change. */
export async function setLongVideos(value: LongVideos, undo = false): Promise<ActionResult<LongVideosView>> {
  return mutate('/api/media/long-videos', 'PUT', { enabled: value.enabled, maxMachines: value.maxMachines, ...(undo ? { undo: true } : {}) });
}

/** How long R2 keeps upload originals (every media reader sees it; canEdit for super admins). */
export async function getOriginalsRetention(): Promise<ActionResult<OriginalsRetentionView>> {
  return readResult<OriginalsRetentionView>('/api/media/originals-retention');
}

/** Change it (super admins; audited). `undo` marks the Undo of the previous change. */
export async function setOriginalsRetention(value: { retentionDays: number; maxDays: number }, undo = false): Promise<ActionResult<OriginalsRetentionView>> {
  return mutate('/api/media/originals-retention', 'PUT', { retentionDays: value.retentionDays, maxDays: value.maxDays, ...(undo ? { undo: true } : {}) });
}

/** Retry now / Cancel: queued admin jobs, audited per video. */
export async function transcodeAction(videoId: string, action: 'retry-now' | 'cancel'): Promise<ActionResult<unknown>> {
  return mutate(`/api/media/troubleshoot/jobs/${encodeURIComponent(videoId)}/${action}`, 'POST', {});
}

export async function setTroubleshootToken(token: string): Promise<ActionResult<{ token: TroubleshootTokenView; test: TroubleshootTokenTest }>> {
  return mutate('/api/media/troubleshoot/token', 'PUT', { token });
}

export async function testTroubleshootToken(): Promise<ActionResult<{ token: TroubleshootTokenView; test: TroubleshootTokenTest }>> {
  return mutate('/api/media/troubleshoot/token/test', 'POST', {});
}

export async function removeTroubleshootToken(): Promise<ActionResult<{ removed: boolean }>> {
  return mutate('/api/media/troubleshoot/token', 'DELETE', {});
}

/** Provider settings with each provider's health and what makes them unsafe (docs/media-delivery/PROVIDERS.md). */
export async function getMediaProviders(): Promise<MediaProvidersView> {
  return fetchAdmin<MediaProvidersView>('/api/media/providers');
}

/** Replace the provider settings (audited in admin-api under media:delivery; refused with `problems` when unsafe). */
export async function saveMediaProviders(settings: MediaSettings): Promise<ActionResult<MediaProvidersView>> {
  return mutate('/api/media/providers', 'PUT', { settings });
}

/** One provider health pass now (probes each enabled provider). */
export async function checkMediaProviderHealth(): Promise<ActionResult<MediaHealthSnapshot>> {
  return mutate('/api/media/health/check', 'POST', {});
}

/** Pin (or with null, clear) one video's playback providers (audited per video). */
export async function setVideoPlaybackOverride(videoId: string, override: MediaOverride | null): Promise<ActionResult<{ override: MediaOverride | null; media: AdminVideoMedia | null }>> {
  return mutate(`/api/media/videos/${encodeURIComponent(videoId)}/override`, 'PUT', { override });
}

// R2 backfill of existing videos and Bunny retirement (admin-api /api/media/backfill/*, docs/media-delivery/BACKFILL.md)

export type BunnyLibraryView = BunnyLibrarySummary & { nextDeleteAfter: string | null };
export interface BackfillFlipResult {
  flipped?: string[];
  refused?: { videoId: string; problem: string }[];
  verification?: { videos: number; verified: number };
}

/** This environment: videos without an R2 rendition, likely and ceiling cost (live counts). */
export async function getBackfillOverview(): Promise<BackfillOverview> {
  return (await fetchAdmin<{ overview: BackfillOverview }>('/api/media/backfill/overview')).overview;
}

export async function listBackfillRuns(): Promise<BackfillRun[]> {
  return (await fetchAdmin<{ runs: BackfillRun[] }>('/api/media/backfill/runs?limit=20')).runs;
}

export async function getBackfillRun(id: string): Promise<ActionResult<{ run: BackfillRun }>> {
  return mutate(`/api/media/backfill/runs/${encodeURIComponent(id)}`, 'GET', undefined);
}

export async function listBackfillItems(id: string, params: { state?: BackfillItemState; cursor?: string | null } = {}): Promise<ActionResult<{ items: BackfillItem[]; cursor: string | null }>> {
  const query = new URLSearchParams({ limit: '50' });
  if (params.state) query.set('state', params.state);
  if (params.cursor) query.set('cursor', params.cursor);
  return mutate(`/api/media/backfill/runs/${encodeURIComponent(id)}/items?${query}`, 'GET', undefined);
}

/** A new run: api-videos estimates it in the background (status estimating → estimated). */
export async function createBackfillRun(scope: BackfillScope): Promise<ActionResult<{ run: BackfillRun }>> {
  return mutate('/api/media/backfill/runs', 'POST', { scope });
}

export async function saveBackfillSettings(id: string, settings: Partial<BackfillSettings>): Promise<ActionResult<{ run: BackfillRun }>> {
  return mutate(`/api/media/backfill/runs/${encodeURIComponent(id)}/settings`, 'PUT', { settings });
}

export async function backfillRunAction(id: string, action: 'start' | 'pause' | 'cancel' | 'retry-failed'): Promise<ActionResult<{ run: BackfillRun; retried?: number }>> {
  return mutate(`/api/media/backfill/runs/${encodeURIComponent(id)}/${action}`, 'POST', {});
}

export async function retryBackfillItem(runId: string, videoId: string): Promise<ActionResult<{ retried: boolean; why?: string }>> {
  return mutate('/api/media/backfill/items/retry', 'POST', { runId, videoId });
}

/** Play R2 first (Bunny stays the fallback): verified videos, a channel, or everywhere; `undo` puts it back. */
export async function flipBackfill(input: { target: 'videos'; videoIds: string[]; undo?: boolean } | { target: 'channel'; channelId: string; undo?: boolean } | { target: 'global'; undo?: boolean }): Promise<ActionResult<BackfillFlipResult>> {
  return mutate('/api/media/backfill/flip', 'POST', input);
}

export async function getChannelVerification(channelId: string): Promise<ActionResult<{ videos: number; verified: number }>> {
  return mutate(`/api/media/backfill/channels/${encodeURIComponent(channelId)}/verification`, 'GET', undefined);
}

export async function listBunnyLibraries(): Promise<BunnyLibraryView[]> {
  return (await fetchAdmin<{ libraries: BunnyLibraryView[] }>('/api/media/backfill/libraries')).libraries;
}

export async function listBunnyRemovals(libraryId: number, params: { status?: string; cursor?: string | null } = {}): Promise<ActionResult<{ removals: BunnyRemoval[]; cursor: string | null }>> {
  const query = new URLSearchParams({ limit: '50' });
  if (params.status) query.set('status', params.status);
  if (params.cursor) query.set('cursor', params.cursor);
  return mutate(`/api/media/backfill/libraries/${libraryId}/removals?${query}`, 'GET', undefined);
}

/** Retire a Bunny library: schedule its verified videos for removal after the grace period (typed confirmation). */
export async function scheduleBunnyRemovals(libraryId: number, graceDays: number, confirm: string): Promise<ActionResult<{ scheduled: number; deleteAfter: string }>> {
  return mutate(`/api/media/backfill/libraries/${libraryId}/removals`, 'POST', { graceDays, confirm });
}

export async function cancelBunnyRemovals(libraryId: number): Promise<ActionResult<{ cancelled: number }>> {
  return mutate(`/api/media/backfill/libraries/${libraryId}/removals/cancel`, 'POST', {});
}

export async function retryBunnyRemoval(videoId: string): Promise<ActionResult<unknown>> {
  return mutate('/api/media/backfill/removals/retry', 'POST', { videoId });
}

// Admin jobs (heavy actions queued in api-videos; admin-api /api/content/jobs)

export async function listAdminJobs(params: { status?: AdminJobStatus; targetKind?: string; targetId?: string; limit?: number } = {}): Promise<AdminJob[]> {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined) query.set(key, String(value));
  const suffix = query.size ? `?${query}` : '';
  return (await fetchAdmin<{ items: AdminJob[] }>(`/api/content/jobs${suffix}`)).items;
}

/** Queues a failed job again (it needs the permissions of the action it re-runs; audited). */
export async function retryAdminJob(id: string): Promise<ActionResult<AdminJob>> {
  return mutate(`/api/content/jobs/${encodeURIComponent(id)}/retry`, 'POST', {});
}

// Restore legacy profile fields (users:manage): dry run, then a queued job

export async function getLegacyRestorePlan(): Promise<LegacyRestorePlan> {
  return fetchAdmin<LegacyRestorePlan>('/api/content/legacy-profiles/plan');
}

/** Runs the current dry run (every planned profile); admin-api audits each profile first. */
export async function startLegacyRestore(): Promise<ActionResult<{ job: AdminJob }>> {
  return mutate('/api/content/legacy-profiles/restore', 'POST', {});
}

// Uploads that go on now or ended in the last 14 days (admin-api videos:uploads)
export async function getUploads(page: { limit: number; cursor?: string }): Promise<AdminUploadsPage> {
  return fetchAdmin<AdminUploadsPage>(`/api/uploads?${new URLSearchParams({ limit: String(page.limit), ...(page.cursor ? { cursor: page.cursor } : {}) })}`);
}

// Stale uploads: abandoned upload placeholders and Bunny orphans (admin-api videos:uploads)
export async function getStaleUploads(page: { status?: string; limit: number; cursor?: string }): Promise<StaleUploadsResponse> {
  const query = new URLSearchParams({ limit: String(page.limit), ...(page.status ? { status: page.status } : {}), ...(page.cursor ? { cursor: page.cursor } : {}) });
  return fetchAdmin<StaleUploadsResponse>(`/api/uploads/stale?${query}`);
}

export async function scanStaleUploads(): Promise<ActionResult<ReaperSweep>> {
  return mutate('/api/uploads/stale/scan', 'POST', {});
}

export async function deleteStaleUploads(ids: string[]): Promise<ActionResult<StaleUploadActionResult>> {
  return mutate('/api/uploads/stale/delete', 'POST', { ids });
}

export async function keepStaleUploads(ids: string[]): Promise<ActionResult<StaleUploadActionResult>> {
  return mutate('/api/uploads/stale/keep', 'POST', { ids });
}

export async function retryStaleUploads(ids: string[]): Promise<ActionResult<StaleUploadActionResult>> {
  return mutate('/api/uploads/stale/retry', 'POST', { ids });
}

export async function setReaperMode(mode: ReaperMode): Promise<ActionResult<{ mode: ReaperMode }>> {
  return mutate('/api/uploads/stale/mode', 'POST', { mode });
}

// ---------- AI category suggestions ----------

export async function listCategorySuggestions(params: { view?: string; category?: string; videoId?: string; limit?: number; offset?: number } = {}): Promise<CategorySuggestionList> {
  const q = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== '') q.set(key, String(value));
  const query = q.toString();
  return fetchAdmin<CategorySuggestionList>(`/api/category-suggestions${query ? `?${query}` : ''}`);
}

export async function getCategorySuggestionStats(): Promise<CategorySuggestionStats> {
  return fetchAdmin<CategorySuggestionStats>('/api/category-suggestions/stats');
}

export async function acceptCategorySuggestions(videoIds: string[]): Promise<ActionResult<{ results: CategoryBulkResult[] }>> {
  return mutate('/api/category-suggestions/accept', 'POST', { videoIds });
}

export async function setVideoCategories(videoIds: string[], category: string): Promise<ActionResult<{ results: CategoryBulkResult[] }>> {
  return mutate('/api/category-suggestions/set', 'POST', { videoIds, category });
}

export async function retryCategorySuggestions(videoIds: string[]): Promise<ActionResult<{ results: CategoryBulkResult[] }>> {
  return mutate('/api/category-suggestions/retry', 'POST', { videoIds });
}

export async function runCategoryBackfill(params: { dryRun: boolean; cursor?: string }): Promise<ActionResult<CategoryBackfillPage>> {
  return mutate('/api/category-suggestions/backfill', 'POST', params);
}

export async function updateCategorizeConfig(patch: Partial<CategorizeConfigView>): Promise<ActionResult<CategorizeConfigView>> {
  return mutate('/api/category-suggestions/config', 'PUT', patch);
}

// Short vs video formats (admin-api /api/video-format; videos:format)

export async function getLatestVideoFormatRun(): Promise<VideoFormatRunView | null> {
  return fetchAdmin<VideoFormatRunView | null>('/api/video-format/runs/latest');
}

export async function startVideoFormatBackfill(dryRun: boolean): Promise<ActionResult<VideoFormatRunView>> {
  return mutate('/api/video-format/backfill', 'POST', { dryRun });
}

export async function listFlaggedVideoFormats(limit = 25, offset = 0): Promise<FlaggedVideoList> {
  return fetchAdmin<FlaggedVideoList>(`/api/video-format/flagged?limit=${limit}&offset=${offset}`);
}

export async function setVideoFormat(ids: string[], format: 'short' | 'video' | 'auto'): Promise<ActionResult<{ results: Array<{ id: string; changed: boolean; error?: string }> }>> {
  return mutate('/api/video-format/set', 'POST', { ids, format });
}

// ---------- Errors (errors:read / errors:manage) ----------

export async function listErrorGroups(query: string): Promise<ErrorGroupList> {
  return fetchAdmin<ErrorGroupList>(`/api/errors/groups${query ? `?${query}` : ''}`);
}

export async function getErrorCounts(): Promise<ErrorCounts> {
  return fetchAdmin<ErrorCounts>('/api/errors/counts');
}

export async function getErrorFacets(): Promise<ErrorFacets> {
  return fetchAdmin<ErrorFacets>('/api/errors/facets');
}

/** The group of a reference a user quoted, or null when it is unknown. */
export async function findErrorRef(ref: string): Promise<string | null> {
  try {
    return (await fetchAdmin<{ groupId: string }>(`/api/errors/refs/${encodeURIComponent(ref)}`)).groupId;
  } catch (error) {
    if (error instanceof AdminApiError && error.status === 404) return null;
    throw error;
  }
}

/** `query`: the item page (cause, itemsOffset). */
export async function getErrorGroup(id: string, query = ''): Promise<ErrorGroupDetail> {
  return fetchAdmin<ErrorGroupDetail>(`/api/errors/groups/${encodeURIComponent(id)}${query ? `?${query}` : ''}`);
}

/** The Needs action tab: one row per cause (#2198). */
export async function listNeedsActionCauses(query: string): Promise<NeedsActionCauseList> {
  return fetchAdmin<NeedsActionCauseList>(`/api/errors/causes${query ? `?${query}` : ''}`);
}

/** Queues one Retry all run over a cause's items (null cause: the group's items without one yet). */
export async function retryNeedsActionCause(groupId: string, cause: string | null): Promise<ActionResult<{ queued: number; skipped: number }>> {
  return mutate('/api/errors/causes/retry', 'POST', { groupId, cause });
}

export async function dismissNeedsActionCause(groupId: string, cause: string | null): Promise<ActionResult<{ closed: number }>> {
  return mutate('/api/errors/causes', 'PATCH', { groupId, cause, status: 'dismissed' });
}

/** Status and/or assignee ("me" assigns to the caller, null unassigns). */
export async function updateErrorGroup(id: string, patch: { status?: ErrorStatus; assignee?: 'me' | null }): Promise<ActionResult<{ group: ErrorGroup }>> {
  return mutate(`/api/errors/groups/${encodeURIComponent(id)}`, 'PATCH', patch);
}

export async function addErrorGroupNote(id: string, body: string): Promise<ActionResult<unknown>> {
  return mutate(`/api/errors/groups/${encodeURIComponent(id)}/notes`, 'POST', { body });
}

/** Deletes a release E2E test group by one of its references (admin-api refuses real groups). */
export async function deleteTestErrorGroup(ref: string): Promise<ActionResult<{ deleted: number }>> {
  try {
    const data = await fetchAdmin<{ deleted: number }>(`/api/errors/test-groups/${encodeURIComponent(ref)}`, { method: 'DELETE' });
    return { ok: true, data };
  } catch (error) {
    await navigateForPasskey(error);
    if (error instanceof AdminApiError) return { ok: false, status: error.status, error: error.message };
    return { ok: false, status: 500, error: error instanceof Error ? error.message : 'Unknown error' };
  }
}

export async function retryNeedsAction(id: string): Promise<ActionResult<{ outcome: { ok: boolean; status: string; result: string }; action: NeedsActionItem }>> {
  return mutate(`/api/errors/actions/${encodeURIComponent(id)}/retry`, 'POST', {});
}

export async function dismissNeedsAction(id: string): Promise<ActionResult<{ action: NeedsActionItem }>> {
  return mutate(`/api/errors/actions/${encodeURIComponent(id)}`, 'PATCH', { status: 'dismissed' });
}

// Thumbnail aspect repair (admin job in api-videos; dry run first)

export async function listThumbnailRuns(): Promise<{ runs: ThumbnailRun[] }> {
  return fetchAdmin<{ runs: ThumbnailRun[] }>('/api/processing/thumbnails');
}

/** Queues a check over every video (or `ids`); dryRun only reports, apply replaces wrong-shape auto frames. */
export async function startThumbnailRepair(dryRun: boolean, ids?: string[]): Promise<ActionResult<{ job: ThumbnailRun }>> {
  return mutate('/api/processing/thumbnails', 'POST', { dryRun, ...(ids?.length ? { ids } : {}) });
}

export async function retryThumbnailRun(id: string): Promise<ActionResult<{ job: ThumbnailRun }>> {
  return mutate(`/api/processing/thumbnails/${encodeURIComponent(id)}/retry`, 'POST', {});
}

/** Every index's latest rebuild (Errors page › Index rebuilds, super admins). */
export async function getIndexRebuilds(): Promise<ActionResult<{ items: IndexRebuildState[] }>> {
  try {
    return { ok: true, data: await fetchAdmin<{ items: IndexRebuildState[] }>('/api/processing/index-rebuilds') };
  } catch (error) {
    await navigateForPasskey(error);
    if (error instanceof AdminApiError) return { ok: false, status: error.status, error: error.message };
    return { ok: false, status: 500, error: error instanceof Error ? error.message : 'Unknown error' };
  }
}

/** Rebuild any index, flagged or not (Errors page › Index rebuilds, super admins): the same job as the flagged Rebuild; returns the running one if any. */
export async function startAnyIndexRebuild(kind: IndexRebuildKind): Promise<ActionResult<{ job: AdminJob; existing: boolean }>> {
  return mutate('/api/processing/index-rebuilds', 'POST', { kind });
}

/** Queues a rebuild of one index (Errors page, "Index out of sync"): an ownership kind or a search table; returns the running one if any. */
export async function startIndexRebuild(kind: IndexRebuildKind): Promise<ActionResult<{ job: AdminJob; existing: boolean }>> {
  return mutate('/api/processing/index-rebuild', 'POST', { kind });
}

// Platform settings: what opening the notification menu does (admin-api /api/notification-settings;
// reading for every admin role, changing needs settings:manage; audited)

export async function getNotificationPlatformSettings(): Promise<import('@al-ummah/shared-types').NotificationPlatformSettings> {
  return fetchAdmin('/api/notification-settings');
}

export async function getNotificationSettingsHistory(): Promise<{ entries: { id: string; oldValue: string | null; newValue: string; actorId: string; createdAt: string; failed?: true }[] }> {
  return fetchAdmin('/api/notification-settings/history?limit=10');
}

export async function saveNotificationPlatformSettings(
  menuOpen: import('@al-ummah/shared-types').NotificationMenuOpenMode,
): Promise<ActionResult<import('@al-ummah/shared-types').NotificationPlatformSettings>> {
  return mutate('/api/notification-settings', 'PUT', { menuOpen });
}

// Platform settings: per-user download request rate limit (admin-api /api/download-rate-limit;
// reading for every admin role, changing needs settings:manage; audited)

export async function getDownloadRateLimitSettings(): Promise<import('@al-ummah/shared-types').DownloadRateLimitSettings> {
  return fetchAdmin('/api/download-rate-limit');
}

export async function getDownloadRateLimitHistory(): Promise<{
  entries: { id: string; oldValue: string | null; newValue: string; actorId: string; createdAt: string }[];
}> {
  return fetchAdmin('/api/download-rate-limit/history?limit=10');
}

// Retention (#1432, Platform settings → Retention): every admin role reads it; super admins
// (ops:manage) change it, audited in admin-api

export async function getRetentionSettings(): Promise<import('@al-ummah/shared-types').RetentionView> {
  return fetchAdmin('/api/retention');
}

export async function getRetentionHistory(): Promise<{
  entries: { id: string; oldValue: string | null; newValue: string; actorId: string; createdAt: string }[];
}> {
  return fetchAdmin('/api/retention/history?limit=10');
}

export async function saveRetentionSettings(input: {
  softDeleteDays: number;
  errorDays: number;
}): Promise<ActionResult<import('@al-ummah/shared-types').RetentionView>> {
  const result = await mutate<import('@al-ummah/shared-types').RetentionView>('/api/retention', 'PUT', input);
  // This isolate's copy text follows at once (lib/retention-params.ts)
  if (result.ok) rememberRetention(result.data);
  return result;
}

// Retention purges ("Purge now", lib/retention-purge.ts in admin-api): the latest run of each purge, read by the
// page and polled by the card while a run is open; starting one needs ops:manage (super admins) and is audited
export async function readRetentionPurges(): Promise<ActionResult<import('@al-ummah/shared-types').RetentionPurgesView>> {
  return mutate('/api/retention/purges', 'GET', undefined);
}

export async function startRetentionPurge(
  purge: import('@al-ummah/shared-types').RetentionPurge,
): Promise<ActionResult<{ run: import('@al-ummah/shared-types').RetentionPurgeRun; existing: boolean }>> {
  return mutate(`/api/retention/purges/${encodeURIComponent(purge)}`, 'POST', {});
}

export async function saveDownloadRateLimitSettings(input: {
  perDay: number;
  burstPerMinute: number;
}): Promise<ActionResult<import('@al-ummah/shared-types').DownloadRateLimitSettings>> {
  return mutate('/api/download-rate-limit', 'PUT', input);
}

// Platform settings: rate limits and community upload sizes (admin-api /api/platform-limits, #1430;
// every admin role reads; rate limits need ops:manage to change, upload sizes settings:manage; audited)

export async function getEdgeRateLimits(): Promise<import('@al-ummah/shared-types').EdgeRateLimitsView> {
  return fetchAdmin('/api/platform-limits/rate-limits');
}

export async function saveEdgeRateLimits(
  limits: import('@al-ummah/shared-types').EdgeRateLimits,
): Promise<ActionResult<import('@al-ummah/shared-types').EdgeRateLimitsView>> {
  return mutate('/api/platform-limits/rate-limits', 'PUT', { limits });
}

export async function getCommunityUploadLimits(): Promise<import('@al-ummah/shared-types').CommunityUploadLimitsView> {
  return fetchAdmin('/api/platform-limits/community-uploads');
}

export async function saveCommunityUploadLimits(
  input: import('@al-ummah/shared-types').CommunityUploadSizes,
): Promise<ActionResult<import('@al-ummah/shared-types').CommunityUploadLimitsView>> {
  return mutate('/api/platform-limits/community-uploads', 'PUT', input);
}

/** How many other channels a video can have (every admin role reads, settings:manage changes). */
export async function getCollaboratorLimit(): Promise<import('@al-ummah/shared-types').CollaboratorLimitView> {
  return fetchAdmin('/api/platform-limits/collaborators');
}

export async function saveCollaboratorLimit(max: number): Promise<ActionResult<import('@al-ummah/shared-types').CollaboratorLimitView>> {
  return mutate('/api/platform-limits/collaborators', 'PUT', { max });
}

/** Whether every new comment waits for its channel's approval (Comments → Settings). */
export async function getCommentApproval(): Promise<import('@al-ummah/shared-types').CommentApprovalView> {
  return fetchAdmin('/api/platform-limits/comment-approval');
}

export async function saveCommentApproval(required: boolean): Promise<ActionResult<import('@al-ummah/shared-types').CommentApprovalView>> {
  return mutate('/api/platform-limits/comment-approval', 'PUT', { required });
}

export async function getPlatformLimitsHistory(key: 'rate-limits' | 'community-uploads' | 'collaborators' | 'comment-approval'): Promise<{
  entries: { id: string; oldValue: string | null; newValue: string; actorId: string; createdAt: string }[];
}> {
  return fetchAdmin(`/api/platform-limits/history?key=${key}&limit=10`);
}

// Platform settings: alert and contact recipients per kind (admin-api /api/alert-recipients, #1433;
// admins and super admins read, super admins change; audited)

export interface AlertRecipientsView {
  recipients: import('@al-ummah/shared-types').AlertRecipients;
  defaults: import('@al-ummah/shared-types').AlertRecipients;
  limits: Record<import('@al-ummah/shared-types').AlertRecipientKind, { min: number; max: number }>;
  /** Listed addresses that belong to an active admin account (error and cost mail reach only those) */
  staffAddresses: string[];
  saved: boolean;
  updatedBy: string | null;
  updatedAt: string | null;
  canEdit: boolean;
  /** After a save: false when the status Worker's copy (STATUS_DB) could not be updated; saving again retries it */
  statusMirrored?: boolean;
}

export async function getAlertRecipients(): Promise<AlertRecipientsView> {
  return fetchAdmin('/api/alert-recipients');
}

export async function getAlertRecipientsHistory(): Promise<{
  entries: { id: string; oldValue: string | null; newValue: string; actorId: string; createdAt: string }[];
}> {
  return fetchAdmin('/api/alert-recipients/history?limit=10');
}

export async function saveAlertRecipients(recipients: import('@al-ummah/shared-types').AlertRecipients): Promise<ActionResult<AlertRecipientsView>> {
  return mutate('/api/alert-recipients', 'PUT', { recipients });
}

// Review alerts for the native Admin app (admin-api /api/review-alerts): the on-call rota and
// escalation times (every admin role reads, review_alerts:manage changes; audited), the daily
// timings, and each staff member's push devices with "Sign out this device".

export interface ReviewAlertsView {
  settings: import('@al-ummah/shared-types').ReviewAlertSettings;
  updatedBy: string | null;
  updatedAt: string | null;
  canManage: boolean;
}

export interface ReviewTimingDayView {
  day: string;
  held: number;
  decided: number;
  toAlert: { p50: number | null; p90: number | null };
  toOpen: { p50: number | null; p90: number | null };
  toClaim: { p50: number | null; p90: number | null };
  toDecision: { p50: number | null; p90: number | null };
}

export interface StaffDeviceView {
  installId: string;
  app: 'viewer' | 'studio' | 'admin';
  platform: string;
  provider: string;
  tokenHint: string;
  locale: string | null;
  appVersion: string | null;
  createdAt: number;
  updatedAt: number;
}

export async function getReviewAlertSettings(): Promise<ReviewAlertsView> {
  return fetchAdmin('/api/review-alerts/settings');
}

export async function saveReviewAlertSettings(
  settings: import('@al-ummah/shared-types').ReviewAlertSettings,
): Promise<ActionResult<{ settings: import('@al-ummah/shared-types').ReviewAlertSettings; previous: import('@al-ummah/shared-types').ReviewAlertSettings }>> {
  return mutate('/api/review-alerts/settings', 'PUT', settings);
}

export async function getReviewAlertTimings(days = 14): Promise<{ days: ReviewTimingDayView[] }> {
  return fetchAdmin(`/api/review-alerts/stats?days=${days}`);
}

export async function listStaffDevices(userId: string): Promise<ActionResult<{ devices: StaffDeviceView[] }>> {
  try {
    return { ok: true, data: await fetchAdmin(`/api/review-alerts/devices?userId=${encodeURIComponent(userId)}`) };
  } catch (error) {
    if (error instanceof AdminApiError) return { ok: false, status: error.status, error: error.message };
    return { ok: false, status: 500, error: error instanceof Error ? error.message : 'Unknown error' };
  }
}

export async function signOutStaffDevice(userId: string, installId: string): Promise<ActionResult<{ installId: string }>> {
  return mutate(`/api/review-alerts/devices/${encodeURIComponent(installId)}?userId=${encodeURIComponent(userId)}`, 'DELETE', {});
}

// Social posting (admin-api /api/social, wiki AUN-SOCIAL SOC-1): kill switches, the X spend cap, network setup
// (X app, Telegram bot), 7-day activity and failures. Every admin role reads; changes need settings:manage, audited.

export interface SocialAdminView {
  settings: import('@al-ummah/shared-types').SocialPlatformSettings;
  readiness: Record<import('@al-ummah/shared-types').SocialNetwork, { configured: boolean; missing?: string }>;
  telegramBot: string | null;
  callbacks: { x: string };
  spend: { month: string; x: { costUsd: number; posts: number; capUsd: number } };
  /** The most the X cap may be: the monthly budget once set (#1427), else the hard ceiling. Absent from an older admin-api. */
  xCapCeiling?: { maxUsd: number; fromBudget: boolean };
  deliveries7d: { network: string; status: string; n: number }[];
  accounts: { network: string; status: string; n: number }[];
  recentFailures: {
    id: string;
    channel_id: string;
    /** The channel's name (null when the channel is gone); shown instead of the id */
    channel_name: string | null;
    channel_name_localized?: Record<string, string>;
    network: string;
    event: string;
    entity_id: string;
    entity_title: string | null;
    /** shared-types socialFailureReason(last_error): explained in en/ar; the raw text sits behind a toggle */
    reason: import('@al-ummah/shared-types').SocialFailureReason;
    last_error: string | null;
    updated_at: string;
  }[];
}

export interface SocialHistoryEntry {
  id: string;
  key: string;
  oldValue: string | null;
  newValue: string;
  actorId: string;
  /** The admin's name (display name, else email); null when it could not be looked up */
  actorName: string | null;
  createdAt: string;
}

export async function getSocialAdmin(): Promise<SocialAdminView> {
  return fetchAdmin('/api/social');
}

export async function getSocialHistory(): Promise<{ entries: SocialHistoryEntry[] }> {
  return fetchAdmin('/api/social/history?limit=10');
}

/** A refused cap (x_cap_over_budget / invalid_x_cap) carries the ceiling as it is now (`maxUsd`). */
export async function saveSocialSettings(
  settings: import('@al-ummah/shared-types').SocialPlatformSettings,
): Promise<ActionResult<{ settings: import('@al-ummah/shared-types').SocialPlatformSettings }> & { maxUsd?: number }> {
  try {
    const data = await fetchAdmin<{ settings: import('@al-ummah/shared-types').SocialPlatformSettings }>('/api/social/settings', { method: 'PUT', body: JSON.stringify(settings) });
    return { ok: true, data };
  } catch (error) {
    await navigateForPasskey(error);
    if (error instanceof AdminApiError) {
      const maxUsd = error.body?.maxUsd;
      return { ok: false, status: error.status, error: error.message, ...(error.code ? { code: error.code } : {}), ...(typeof maxUsd === 'number' && Number.isFinite(maxUsd) && maxUsd >= 0 ? { maxUsd } : {}) };
    }
    return { ok: false, status: 500, error: error instanceof Error ? error.message : 'Unknown error' };
  }
}

export async function saveSocialCredentials(network: 'x' | 'telegram', values: Record<string, string>): Promise<ActionResult<{ readiness: unknown }>> {
  return mutate(`/api/social/credentials/${network}`, 'PUT', values);
}

export async function clearSocialCredentials(network: 'x' | 'telegram'): Promise<ActionResult<{ readiness: unknown }>> {
  try {
    const data = await fetchAdmin<{ readiness: unknown }>(`/api/social/credentials/${network}`, { method: 'DELETE' });
    return { ok: true, data };
  } catch (error) {
    await navigateForPasskey(error);
    if (error instanceof AdminApiError) return { ok: false, status: error.status, error: error.message };
    return { ok: false, status: 500, error: error instanceof Error ? error.message : 'Unknown error' };
  }
}

// Mobile apps (admin-api /api/site-settings/mobile-apps, shared-types mobile-apps.ts): Apple Team ID and
// bundle ids, Android packages and fingerprints, attestation switches. Every admin role reads;
// admins and super admins change it; each change is audited.

export interface MobileAppsView {
  settings: import('@al-ummah/shared-types').MobileAppsSettings;
  /** The environment these settings are for; production refuses the CI signing key's fingerprint */
  environment: import('@al-ummah/shared-types').MobileAppsEnvironment;
  isDefault: boolean;
  updatedBy: string | null;
  updatedAt: string | null;
  preview: {
    appleAppSiteAssociation: import('@al-ummah/shared-types').AppleAppSiteAssociation | null;
    assetLinks: import('@al-ummah/shared-types').AssetLinkStatement[] | null;
    attestation: import('@al-ummah/shared-types').PublicAttestationConfig;
  };
  /** The Google service account key Play Integrity uses (never the key itself); null when its state could not be read */
  playIntegrityKey?: import('@al-ummah/shared-types').PlayIntegrityKeyView | null;
}

export interface MobileAppsChange {
  id: string;
  oldValue: import('@al-ummah/shared-types').MobileAppsSettings | null;
  newValue: import('@al-ummah/shared-types').MobileAppsSettings;
  actorId: string;
  createdAt: string;
}

export async function getMobileApps(): Promise<MobileAppsView> {
  return fetchAdmin('/api/site-settings/mobile-apps');
}

export async function getMobileAppsHistory(): Promise<MobileAppsChange[]> {
  return (await fetchAdmin<{ entries: MobileAppsChange[] }>('/api/site-settings/mobile-apps/history?limit=10')).entries;
}

export async function saveMobileApps(settings: import('@al-ummah/shared-types').MobileAppsSettings): Promise<ActionResult<MobileAppsView>> {
  return mutate('/api/site-settings/mobile-apps', 'PUT', { settings });
}

/**
 * The Google service account key Play Integrity uses (super admins). The JSON key passes through
 * here once, to admin-api, which seals and tests it: it is never logged, returned or kept.
 */
export interface PlayIntegrityKeyResult {
  playIntegrityKey: import('@al-ummah/shared-types').PlayIntegrityKeyView;
  test?: { ok: boolean; code: import('@al-ummah/shared-types').PlayIntegrityTestCode; status: number };
}

export async function savePlayIntegrityKey(value: string): Promise<ActionResult<PlayIntegrityKeyResult>> {
  return mutate('/api/site-settings/mobile-apps/play-integrity-key', 'PUT', { value });
}

export async function testPlayIntegrityKey(): Promise<ActionResult<PlayIntegrityKeyResult>> {
  return mutate('/api/site-settings/mobile-apps/play-integrity-key/test', 'POST', {});
}

export async function removePlayIntegrityKey(): Promise<ActionResult<PlayIntegrityKeyResult>> {
  return mutate('/api/site-settings/mobile-apps/play-integrity-key', 'DELETE', {});
}

// YouTube import (wiki AUN-YT-IMPORT; admin-api /api/youtube-import/settings, media:manage, audited
// key youtube-import:settings). The client secret is write only (PUT /client-secret, audited key
// youtube-import:client-secret without the value): it is never returned, only whether it is present.

export async function getYoutubeImportSettings(): Promise<import('@al-ummah/shared-types').YoutubeImportSettingsView> {
  return fetchAdmin('/api/youtube-import/settings');
}

export async function saveYoutubeImportSettings(
  patch: { enabled?: boolean; clientId?: string },
): Promise<ActionResult<import('@al-ummah/shared-types').YoutubeImportSettingsView>> {
  return mutate('/api/youtube-import/settings', 'PUT', patch);
}

export async function saveYoutubeImportClientSecret(value: string): Promise<ActionResult<import('@al-ummah/shared-types').YoutubeImportSettingsView>> {
  return mutate('/api/youtube-import/client-secret', 'PUT', { value });
}

/** Puts failed per-object index repairs back in the repair job's queue: one, or all when `target` is omitted. */
export async function retryIndexRepairs(target?: { entity: string; id: string }): Promise<ActionResult<{ rearmed: number; job: AdminJob | null }>> {
  return mutate('/api/processing/index-repairs/retry', 'POST', target ?? {});
}

export async function getQafSettings(): Promise<QafSettings> {
  return fetchAdmin<QafSettings>('/api/qaf');
}

export async function saveQafSettings(input: Partial<QafLimits> & { key?: string | null }): Promise<ActionResult<QafSettings>> {
  return mutate<QafSettings>('/api/qaf', 'PUT', input);
}

// Platform credentials (admin-api /api/platform-credentials, credentials:manage = Super Admin): write
// only, audited. The value is sent once to be sealed and never comes back.

type CredentialChange = { view: import('@al-ummah/shared-types').PlatformCredentialView; test: import('@al-ummah/shared-types').PlatformCredentialTest };

export async function getPlatformCredentials(): Promise<import('@al-ummah/shared-types').PlatformCredentialView[]> {
  return fetchAdmin('/api/platform-credentials');
}

export async function replacePlatformCredential(id: string, value: string): Promise<ActionResult<CredentialChange>> {
  return mutate(`/api/platform-credentials/${encodeURIComponent(id)}`, 'PUT', { value });
}

export async function testPlatformCredential(id: string): Promise<ActionResult<CredentialChange>> {
  return mutate(`/api/platform-credentials/${encodeURIComponent(id)}/test`, 'POST', {});
}

/** Create / Rotate with the token manager: the error's code says why it could not (never a value). */
export async function createPlatformCredential(
  id: string,
): Promise<ActionResult<CredentialChange & { previousRevoked: boolean; previousKept: 'none' | 'not_minted_here' | 'revoke_failed' | null }>> {
  return mutate(`/api/platform-credentials/${encodeURIComponent(id)}/create`, 'POST', {});
}
