import { provide } from '../lib/late';
import { bulkTranscribeCursor, bulkTranscribeStart } from '../endpoints/video/bulkTranscribe';
import { bulkTranscribeRun, findBulkTranscribe, previewBulkTranscribe, retryBulkTranscribe, startBulkTranscribe, type BulkTranscribeEnv } from '../lib/captions/bulk-transcribe';
import { type AdminCaptionVersion, AUDIO_TRACK_MAX_BYTES, importAudioTrackLanguage, type AudioTrack } from '@al-ummah/shared-types';
import { addTrack, AudioTrackError, queueTrackJob, storedBytes, trackAllowance, videoSeconds, writeChunk, type AudioTracksEnv } from '../lib/audio-tracks/service';
import { DuplicateVideoBusy } from '../lib/duplicates/leases';
import { bodyLimit } from 'hono/body-limit';
import { hasOnlyPlaceholderTitles, parseTitleSuggestion, placeholderTitleSnapshot, TITLE_SUGGESTION_MAX, VIDEO_TITLE_MAX } from '@al-ummah/shared-types';
import { readVideoTitleSuggestion, saveVideoTitleSuggestion, suggestCaptionTitle, titleCaptionSource, TITLE_REQUEST_BYTES } from '../lib/translate/title-suggestion';
import { TranslateHttpError, type InlineTranslateEnv } from '../lib/translate/inline';
/**
 * /internal/admin/* — platform content management for admin-api.
 *
 * Behind the INTERNAL_API_KEY check of every /internal/* path (src/index.ts):
 * only admin-api calls these, after checking the admin's permissions. It
 * passes the acting admin's id in X-Admin-Actor (recorded on suspensions and
 * bans) and writes the audit log itself.
 */
import { channelCollaborationsForAdmin, endCollaborationByTeam, itemCollaborations } from '../lib/admin/collaborations';
import { sendCollaborationNotices } from '../lib/collaborationNotices';
import { MoveError, stopMoveOffer } from '../lib/channelMoves';
import { channelMoveOffers } from '../lib/admin/moveOffers';
import { readMoveMail, recordMoveMail } from '../lib/channelMoveMail';
import { readInviteMail } from '../lib/channelInviteMail';
import { adminAddChannelMember, adminCancelChannelInvite, adminChannelTeam, adminRemoveChannelMember, adminUpdateChannelMemberRole } from '../lib/admin/channelTeam';
import { DEFAULT_TIER_ID, isRetentionPurgeRunId, isTransientStorageError, STORAGE_BUSY_RETRY_AFTER_S } from '@al-ummah/shared-types';
import { readTierChange, recordTierChange, recordTierChangeEmail } from '../lib/tierChanges';
import { readRequestsAllowed, setRequestsAllowed, upgradeMode } from '../lib/upgradeMode';
import { Hono, type Context } from 'hono';
import duplicatesAdminRouter from './duplicates-admin.router';
import { z } from 'zod';
import { moderateLive } from '../lib/admin/liveModeration';
import { holdComment, releaseComment } from '../lib/admin/commentModeration';
import {
	AD_SPONSOR_KINDS,
	ADMIN_CHANNEL_SORTS,
	COLLABORATION_REMOVE_REASON,
	ADMIN_USER_SORTS,
	ADMIN_VIDEO_SORTS,
	ADMIN_VIDEO_STATUSES,
	ADMIN_IMPORT_PAGE_SIZE,
	ADMIN_JOB_KINDS,
	ADMIN_SHORTS_JOB_KINDS,
	ADMIN_SHORTS_JOB_MAX_RANGE_DAYS,
	ADMIN_SHORTS_JOB_STATES,
	ADMIN_SHORTS_JOBS_PAGE_MAX,
	parseShortsJobRange,
	ADMIN_JOB_STATUSES,
	ADMIN_CREATOR_FILTERS,
	MAX_BULK_CREATOR_TIER,
	ADMIN_TIER_REQUEST_FILTERS,
	type AccountNoticeRequest,
	LIVE_PROVIDERS,
} from '@al-ummah/shared-types';
import { listChannels, listComments, listUsers, listVideos, type WaitUntil } from '../lib/admin/directory';
import { searchUsers } from '../lib/admin/userSearch';
import { AccountNoticeBody, accountEmailContact, accountEmailSettings, accountNotice } from '../lib/admin/accountNotices';
import { cleanLookup, lookup } from '../lib/admin/lookup';
import { videoThumbnailFolder } from '../lib/admin/purgeCopies';
import * as admin from '../lib/admin/service';
import { ChannelDesignAdminError, designPanel, resetDesign } from '../lib/channel-design/admin';
import { checkImage, checkThumbnailShapeFor, storeImage } from '../lib/admin/images';
import { AdImageError, adImageStored, storeAdImage } from '../lib/ads/image';
import { checkAdLink } from '../lib/ads/link-check';
import { canCancel, canRetry, cancelJob, cancellableKind, countJobs, getJob, getJobWithLog, lastWatchdogRun, listJobsPage, retryJob, sweepStalledJobs } from '../lib/admin/jobs';
import { adminJobFailed } from '../lib/admin/jobFailed';
import { countRetryableFailed, retryFailedProgress, startRetryFailed } from '../lib/admin/retryFailed';
import { listProfileEmailJobs, profileEmailsReport, startProfileEmails } from '../lib/admin/profile-emails';
import { LegacyRestoreError } from '../lib/admin/legacy-restore';
import { isDeletionKind, listDeletions } from '../lib/admin/deletions';
import { logger } from '../lib/logger';
import { listShortsJobs, shortsJobDetail, shortsJobFullLog, shortsJobsSummary, toAdminExtract, toAdminRun, type ShortsAdminEnv } from '../lib/shorts/adminJobs';
import { ShortSuggestionHttpError, adminCancelShortSuggestionRun, adminRetryShortSuggestionRun } from '../lib/shorts/suggestions';
import { ShortExtractError, adminCancelShortExtraction, adminRetryShortExtraction } from '../lib/studio/shorts';
import { PrayerSettingsError, readPrayerAdminSettings, writePrayerAdminSettings } from '../lib/prayer/settings';
import { COUNTRY_METHOD_DEFAULTS, PRAYER_METHOD_IDS, isPrayerMethodId } from '../lib/prayer/methods';
import { hijriKey, prayerKey } from '../lib/prayer/service';
import { apiError } from '../lib/api-error';
import { createSeason, deleteSeason, listSeasons, purgeSeasons, readSeason, restoreSeason, SEASON_ITEMS_MAX, SEASON_ITEM_TYPES, SEASON_KINDS, SeasonError, updateSeason } from '../lib/islamic-seasons';
import R2Repository, { NonVideoRepository } from '../lib/r2Repo';
import type { LiveEnv } from '../lib/live/providers';
import { providerUsage } from '../lib/live/service';
import { listChannelOverrides, readLiveRouting, readSession, removeChannelOverride, resetLiveRouting, setChannelOverride, writeLiveRouting } from '../lib/live/store';
import { compareProviders } from '../lib/live/qoe';
import { readStream, streamEnd, type LiveStreamRecord } from '../lib/live/streams';
import { bulkAssignTier, limitHitsSince, listCreators, tierCounts, withCreatorInfo } from '../lib/admin/creators';
import { createChannelFor, lookupAccount, provisionProfile } from '../lib/admin/invites';
import { invalidateQuranCreditsCache } from '../endpoints/quran/quranCredits';
import { captionBudgetResumeRun, deeplKeySource, readCaptionSettings, readCaptionSettingsWithSources, saveCaptionSettingsAndResume } from '../lib/captions/jobs';
import { listTranslationEditions } from '../lib/quran/translations';
import { readQuranIndex } from '../lib/quran/copy';
import { platformEditions } from '../endpoints/quran/quranTranslations';
import { addGrant, CaptionMinutesError, listGrants, listLedger, readUsage, revokeGrant, subjectOfUser } from '../lib/captions/minutes';
import { readAgentOverride, resolveAgentCallerAccess, setAgentOverride } from '../lib/agents/access';
import { agentUsageByClient } from '../lib/agents/usage';
import { listPullJobs } from '../lib/agents/pull';
import { assignTier, createTier, CreatorTierError, deleteTier, purgeTiers, readAssignment, readDefaultTierId, readDeletedTiers, readTier, readTiers, reorderTiers, requestTierPurge, restoreTier, saveTier, setDefaultTier } from '../lib/creatorTiers';
import { shortLinkClicksReport, siteVisitsReport } from '../lib/site-visits';
import { liveWidget, topVideosWidget, visitsRange } from '../lib/widgets';
import { decideTierRequest, decisionNotificationPayload, listTierRequests, readRequestRow, readTierRequestForAdmin, recordDelivery, TierRequestError, type TierRequestsEnv } from '../lib/tierRequests';
import { enqueueNotification, type NotificationsEnv } from '../lib/notifications';
import { InitiateBodySchema, initiateUpload, type InitiateBody } from '../endpoints/video/uploadInitiate';
import { loadChannelRecord } from '../lib/channelAccess';
import { editedTags } from '../lib/tagInput';
import { CounterpartsBody, STAFF_TAG_TRANSLATE_DAILY_ITEMS, tagCounterparts } from '../lib/tags/counterparts';
import { inBackground } from '../lib/websocket-notify';
import { FromVideoBody, recordKeptTags, tagsFromVideo } from '../lib/tags/from-video';
import { suggestWhileTyping } from '../lib/tags/suggest';
import { FIRST_ORIGINAL_DATE } from '../lib/published';
import { continueOriginalDates, OriginalDatesError, readOriginalDates, startOriginalDatesCheck, type OriginalDatesEnv, type OriginalDatesInput } from '../lib/admin/originalDates';
import { askForEdgeHashes, CHANNEL_VIDEOS_MAX, channelVideos, type ChannelVideosEnv } from '../lib/admin/channelVideos';
import { IMPORT_ATTACH_JOB_KIND, stageImportSidecars, validateSidecars, type AttachEnv } from '../lib/admin/importAttach';
import { attachExistingDate, attachExistingSidecar, existingSidecarReply } from '../lib/admin/importExistingSidecar';
import importSourcesRouter from './importSources.router';
import { ERRORS_RETRY_SUPER_ADMIN_KINDS, getJob as getAdminJob, retryJob as retryAdminJob } from '../lib/admin/jobs';
import { importStatus, type ImportStatusEnv } from '../lib/admin/importStatus';
import { OnDeviceSegmentSchema, submitOnDeviceTranscript } from '../endpoints/captions/captionDrafts';
import { CaptionJobHttpError, requestTranslationJob } from '../lib/captions/jobs';
import { ensureVersions } from '../lib/captions/versionAdopt';
import { creatorNames, toVersion, versionRow, type CaptionVersionsEnv } from '../lib/captions/versions';
import { adminCancelCaptionJob, adminRetryCaptionJob, cancelDuplicateCaptionJobs, listAdminCaptionJobs } from '../lib/captions/adminJobs';
import { SubtitleService } from '../lib/subtitles';
import { normalizeSubtitleLanguage, ADMIN_CAPTION_JOB_FILTERS, ORIGINAL_DATE_LISTS, ORIGINAL_DATES_MAX_VIDEOS, type ExecutionContextLike, ADMIN_CAPTION_JOBS_PAGE_MAX, CAPTION_MAX_LANGUAGES_PER_VIDEO_BOUNDS, CAPTION_REQUEST_ID, PREBUILT_LIMITS, autoTranslateLanguages, defaultCaptionSettings, ingestTargets, type VideoMediaProviders, type VideoObject } from '@al-ummah/shared-types';
import { cancelRenditions, completeRenditions, putRenditionFile, stageRenditions, type PrebuiltEnv, type PrebuiltOutcome, type StagePlan, type WithPrebuilt } from '../lib/media/prebuiltUploads';
import { readMediaSettings } from '../lib/media/settings';
import { featureSwitchState, forgetFeatureSettings, transcriptionOn } from '../lib/features';
import { revokeVideoDownloads, type DownloadRevokeEnv } from '../lib/downloads/revocations';

type Env = { Bindings: admin.AdminServiceEnv & Record<string, unknown> };

/** The request's waitUntil (index passes run after the response); none outside a Worker request. */
const waitUntilOf = (c: { executionCtx: { waitUntil(p: Promise<unknown>): void } }): WaitUntil | undefined => {
	try {
		const ctx = c.executionCtx;
		return (p) => ctx.waitUntil(p);
	} catch {
		return undefined;
	}
};

/** The request's execution context for the error reporter; none outside a Worker request. */
const executionCtxOf = (c: { executionCtx: ExecutionContextLike }): ExecutionContextLike | undefined => {
	try {
		return c.executionCtx;
	} catch {
		return undefined;
	}
};

const app = new Hono<Env>();
app.route('/duplicates', duplicatesAdminRouter);

const yesNo = z.enum(['yes', 'no']).optional();
const page = {
	page: z.coerce.number().int().min(1).optional(),
	pageSize: z.coerce.number().int().min(1).max(100).optional(),
	// A picker's page (admin-api /api/suggest with an empty query): no COUNT over the whole list
	noTotal: z.enum(['1', 'true']).optional().transform((v) => !!v),
};
const ids = z
	.string()
	.optional()
	.transform((v) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : undefined));
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}/).optional();

const ChannelQuery = z.object({
	q: z.string().max(200).optional(),
	verified: yesNo,
	suspended: yesNo,
	ownerId: z.string().max(200).optional(),
	ids,
	createdFrom: date,
	createdTo: date,
	sort: z.enum(ADMIN_CHANNEL_SORTS as [string, ...string[]]).optional(),
	...page,
});

const VideoQuery = z.object({
	q: z.string().max(200).optional(),
	channelId: z.string().max(200).optional(),
	noChannel: z.enum(['1', 'true']).optional().transform((v) => !!v),
	ownerId: z.string().max(200).optional(),
	status: z.enum(ADMIN_VIDEO_STATUSES as [string, ...string[]]).optional(),
	visibility: z.enum(['public', 'private']).optional(),
	hidden: yesNo,
	ids,
	createdFrom: date,
	createdTo: date,
	sort: z.enum(ADMIN_VIDEO_SORTS as [string, ...string[]]).optional(),
	...page,
});

const UserQuery = z.object({
	q: z.string().max(200).optional(),
	banned: yesNo,
	/** a tier id, `none`, needs_tier, has_tier or hit_limit (lib/admin/directory.ts userTierWhere) */
	tier: z.string().max(40).optional(),
	sort: z.enum(ADMIN_USER_SORTS as [string, ...string[]]).optional(),
	...page,
});

const UserSearchQuery = z.object({
	q: z.string().max(200).default(''),
	exclude: ids,
	channelId: z.string().max(200).optional(),
	limit: z.coerce.number().int().min(1).max(20).optional(),
});

/** A usr_ id (what the transfer moves a channel to); an email or @handle is refused with a clear code. */
const USER_ID = /^[A-Za-z0-9_-]{1,200}$/;

const CommentQuery = z.object({
	q: z.string().max(200).optional(),
	videoId: z.string().max(200).optional(),
	userId: z.string().max(200).optional(),
	...page,
});

const CursorQuery = z.object({
	q: z.string().max(200).optional(),
	channelId: z.string().max(200).optional(),
	ownerId: z.string().max(200).optional(),
	cursor: z.string().max(2000).optional(),
	pageSize: z.coerce.number().int().min(1).max(100).optional(),
});

const requiredLocalizedPair = (max: number) =>
	z
		.object({
			en: z.string().trim().min(1).max(max),
			ar: z.string().trim().min(1).max(max),
		})
		.strict();

const optionalLocalizedPair = (max: number) =>
	z
		.object({
			en: z.string().trim().max(max).optional(),
			ar: z.string().trim().max(max).optional(),
		})
		.strict()
		.refine((v) => (!v.en && !v.ar) || (!!v.en && !!v.ar), { message: 'Both en and ar are required when providing a localized value' });

/** An edit of a user's text: the languages it changes (lib/admin/localizedEdit.ts judges the result on the fresh record). */
const editedPair = (max: number) => z.object({ en: z.string().trim().max(max).optional(), ar: z.string().trim().max(max).optional() }).strict();

const ChannelEdit = z
	.object({
		name: z.string().trim().min(1).max(100).optional(),
		nameLocalized: editedPair(100).optional(),
		handle: z.string().trim().min(1).max(60).optional(),
		description: z.string().max(5000).optional(),
		descriptionLocalized: editedPair(5000).optional(),
		avatarUrl: z.string().url().nullable().optional(),
		coverUrl: z.string().url().nullable().optional(),
	})
	.strict();

const VideoEdit = z
	.object({
		title: z.string().trim().min(1).max(VIDEO_TITLE_MAX).optional(),
		titleLocalized: editedPair(VIDEO_TITLE_MAX).optional(),
		description: z.string().max(10000).optional(),
		descriptionLocalized: editedPair(10000).optional(),
		isPublic: z.boolean().optional(),
		tags: editedTags('The new tags').optional(),
	})
	.strict();

const UserEdit = z
	.object({
		displayName: z.string().trim().min(1).max(100).optional(),
		userName: z.string().trim().min(1).max(60).optional(),
		bio: z.string().max(5000).optional(),
	})
	.strict();

const Reason = z.object({ reason: z.string().max(1000).optional() });

function parse<T extends z.ZodTypeAny>(schema: T, value: unknown): z.infer<T> {
	const result = schema.safeParse(value);
	if (!result.success) throw new admin.AdminError(400, 'invalid_request', result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
	return result.data;
}

const actor = (c: Context<Env>) => c.req.header('X-Admin-Actor') || 'admin';
const body = async (c: Context<Env>) => c.req.json().catch(() => ({}));
const ok = (c: Context<Env>, result: unknown) => c.json({ success: true, result });

app.onError((error, c) => {
	if (error instanceof AdImageError) return apiError(c, error.status, error.code);
	if (error instanceof DuplicateVideoBusy) return apiError(c, 409, 'job_in_progress');
	if (error instanceof TranslateHttpError) return apiError(c, error.status as 400, error.code);
	if (error instanceof CaptionJobHttpError) return apiError(c, error.status as 400, error.code);
	if (error instanceof ShortSuggestionHttpError) return apiError(c, error.status as 400, error.code, error.extra);
	if (error instanceof ShortExtractError) return apiError(c, error.status, error.code, error.extra);
	if (error instanceof CaptionMinutesError) {
		return c.json({ success: false, code: error.code, error: error.message }, error.status as 400);
	}
	if (error instanceof CreatorTierError) {
		return c.json({ success: false, code: error.code, error: error.message, ...(error.details ?? {}) }, error.status as 400);
	}
	if (error instanceof TierRequestError) {
		return c.json({ success: false, code: error.code, error: error.message }, error.status as 400);
	}
	if (error instanceof admin.AdminError) {
		return c.json({ success: false, code: error.code, error: error.message }, error.status);
	}
	if (error instanceof PrayerSettingsError) return apiError(c, error.status, error.code, { error: error.detail ?? error.code });
	if (error instanceof SeasonError) return apiError(c, error.status, error.code, { error: error.message });
	if (error instanceof LegacyRestoreError) {
		return c.json({ success: false, code: error.code, error: error.message }, error.status);
	}
	// R2/KV failing for a moment ("(10001) Please try again"), still failing after the retries:
	// a 503 to try again shortly, never a 500 (prod 2026-11-30/12-01, Admin Tools imports)
	if (isTransientStorageError(error)) {
		logger.warn('[AdminInternal] Storage busy', { path: c.req.path, error: error instanceof Error ? error.message : String(error) });
		return apiError(c, 503, 'busy', undefined, { 'Retry-After': String(STORAGE_BUSY_RETRY_AFTER_S), 'X-Error-Expected': 'busy' });
	}
	logger.error('[AdminInternal] Request failed', { path: c.req.path, error: error instanceof Error ? error.message : String(error) });
	return c.json({ success: false, code: 'internal_error', error: 'Internal error' }, 500);
});

// Prayer-time proxy settings (wiki Epic 21 §3, story 21.1c): admin-api checks the permission and audits
const PrayerSettingsBody = z
	.object({
		version: z.number().int().min(0),
		provider: z.string().optional(),
		hijriSource: z.string().optional(),
		limits: z.object({ maxInFlight: z.number().int().optional(), perSecond: z.number().int().optional() }).strict().optional(),
		countryMethods: z.record(z.string(), z.number().int().nullable()).optional(),
	})
	.strict();
app.get('/prayer-settings', async (c) => ok(c, { settings: await readPrayerAdminSettings(c.env as never, { fresh: true }), countryDefaults: COUNTRY_METHOD_DEFAULTS, methods: PRAYER_METHOD_IDS }));
app.put('/prayer-settings', async (c) => ok(c, await writePrayerAdminSettings(c.env as never, parse(PrayerSettingsBody, await body(c)), actor(c))));
// Removes one stored month so the next request asks the provider again (edge copies expire within a day)
const PrayerPurgeBody = z
	.object({ cityId: z.string().regex(/^[1-9][0-9]{0,9}$/), month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/), method: z.number().int(), asr: z.enum(['standard', 'hanafi']) })
	.strict();
app.post('/prayer-cache/purge', async (c) => {
	const input = parse(PrayerPurgeBody, await body(c));
	if (!isPrayerMethodId(input.method)) throw new admin.AdminError(400, 'invalid_request', 'method');
	const settings = await readPrayerAdminSettings(c.env as never, { fresh: true });
	const bucket = (c.env as { global_settings?: R2Bucket }).global_settings;
	if (!bucket) throw new PrayerSettingsError(503, 'storage_unavailable');
	// The city's month and that month's Hijri dates (the city-less /api/hijri copy)
	const keys = [prayerKey(settings.provider, settings.hijriSource, input.method, input.asr, input.cityId, input.month), hijriKey(settings.provider, settings.hijriSource, input.month)];
	await bucket.delete(keys);
	return ok(c, { keys });
});

// Islamic seasons (wiki Epic 21 §4 21.2): admin-api checks the admin's permission and audits each change
const SeasonText = z.object({ en: z.string().max(200), ar: z.string().max(200) }).strict();
const SeasonBody = z
	.object({
		kind: z.enum(SEASON_KINDS),
		title: SeasonText,
		description: z.object({ en: z.string().max(2000), ar: z.string().max(2000) }).strict().optional(),
		source: SeasonText,
		startsOn: z.string(),
		endsOn: z.string(),
		items: z.array(z.object({ type: z.enum(SEASON_ITEM_TYPES), id: z.string().min(1).max(128) }).strict()).max(SEASON_ITEMS_MAX),
		state: z.enum(['draft', 'published']).optional(),
		version: z.number().int().min(1).optional(),
	})
	.strict();
const SeasonList = z.object({ deleted: z.enum(['true', 'false']).optional(), cursor: z.string().max(200).optional(), limit: z.coerce.number().int().min(1).max(100).optional() });
app.get('/islamic-seasons', async (c) => {
	const q = parse(SeasonList, c.req.query());
	return ok(c, await listSeasons(searchDb(c), { deleted: q.deleted === 'true', cursor: q.cursor, limit: q.limit }));
});
app.get('/islamic-seasons/:id', async (c) => {
	const season = await readSeason(searchDb(c), c.req.param('id'));
	if (!season) throw new SeasonError(404, 'not_found');
	return ok(c, season);
});
app.post('/islamic-seasons', async (c) => ok(c, await createSeason(searchDb(c), parse(SeasonBody, await body(c)), actor(c))));
app.put('/islamic-seasons/:id', async (c) => {
	const input = parse(SeasonBody, await body(c));
	if (!input.version) throw new SeasonError(400, 'invalid_request');
	return ok(c, await updateSeason(searchDb(c), c.req.param('id'), input.version, input, actor(c)));
});
app.delete('/islamic-seasons/:id', async (c) => ok(c, await deleteSeason(searchDb(c), c.req.param('id'), actor(c))));
app.post('/islamic-seasons/:id/restore', async (c) => ok(c, await restoreSeason(searchDb(c), c.req.param('id'), actor(c))));
app.post('/islamic-seasons/purge', async (c) => ok(c, { purged: await purgeSeasons(searchDb(c)) }));

// Batch lookup for the admin reports queue: titles, channels, owners and user names of a page in one call
app.post('/lookup', async (c) => ok(c, await lookup(c.env, cleanLookup(await body(c)))));

// Channels
// Site visits (D-SEO-9): landing pages and sources of the videos site, last ?days= (1-365, default 30)
// with the short link clicks of the same days (alummahnow.link, wiki AUN-SHORT-LINKS) as shortLinks
app.get('/analytics/visits', async (c) => {
	const db = (c.env as { NOTIFICATIONS_DB?: D1Database }).NOTIFICATIONS_DB;
	const days = Number(c.req.query('days') ?? 30);
	const [visits, shortLinks] = await Promise.all([siteVisitsReport(db, days), shortLinkClicksReport(db, days)]);
	return ok(c, { ...visits, shortLinks });
});
// The desktop widgets of Admin Tools (admin-api lib/widgets-sections.ts): counts and public titles only
const WidgetDays = z.object({ days: z.enum(['7', '30', '90']).transform(Number) });
const IsoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const WidgetRange = z.object({ from: IsoDay, to: IsoDay, split: IsoDay });
const countersDb = (c: Context<Env>) => {
	const db = (c.env as { NOTIFICATIONS_DB?: D1Database }).NOTIFICATIONS_DB;
	if (!db) throw new admin.AdminError(503, 'not_configured', 'NOTIFICATIONS_DB is not configured');
	return db;
};
app.get('/widgets/live', async (c) => ok(c, await liveWidget(c.env as never)));
app.get('/widgets/videos', async (c) => ok(c, await topVideosWidget({ SEARCH_DB: searchDb(c), NOTIFICATIONS_DB: countersDb(c) }, parse(WidgetDays, c.req.query()).days)));
app.get('/widgets/visits', async (c) => {
	const { from, to, split } = parse(WidgetRange, c.req.query());
	return ok(c, await visitsRange(countersDb(c), from, to, split));
});
app.get('/channels', async (c) => ok(c, await listChannels(c.env, parse(ChannelQuery, c.req.query()) as never, waitUntilOf(c))));
app.get('/channels/:id', async (c) => ok(c, await admin.channelDetail(c.env, c.req.param('id'))));
app.patch('/channels/:id', async (c) => ok(c, await admin.updateChannel(c.env, c.req.param('id'), parse(ChannelEdit, await body(c)))));
app.post('/channels/:id/images/:kind', async (c) => {
	const kind = c.req.param('kind');
	if (kind !== 'avatar' && kind !== 'cover') throw new admin.AdminError(400, 'invalid_image_kind');
	const form = await c.req.parseBody();
	const url = await storeImage(c.env, checkImage(form.photo), kind);
	return ok(c, await admin.updateChannel(c.env, c.req.param('id'), kind === 'avatar' ? { avatarUrl: url } : { coverUrl: url }));
});
// Our own ads (wiki AUN-ADS §4, §9): store a picture, follow a link. admin-api keeps the campaigns
app.post('/ads/images', async (c) => ok(c, await storeAdImage(c.env, checkImage((await c.req.parseBody()).photo))));
app.post('/ads/images/check', async (c) => ok(c, { stored: await adImageStored(c.env, parse(z.strictObject({ key: z.string().max(200) }), await body(c)).key) }));
const AdLinkBody = z.strictObject({ url: z.string().max(2000), website: z.string().max(2000), kind: z.enum(AD_SPONSOR_KINDS) });
app.post('/ads/link-check', async (c) => ok(c, await checkAdLink(c.env, parse(AdLinkBody, await body(c)))));
// Channel design (wiki AUN-CHANNEL-DESIGN §14.4): the Design panel and the reset to the platform default
app.get('/channels/:id/design', async (c) => designAnswer(c, () => designPanel(c.env as never, c.req.param('id'))));
app.post('/channels/:id/design/reset', async (c) => designAnswer(c, async () => resetDesign(c.env as never, c.req.param('id'), actor(c), ((await body(c)) as { reason?: unknown })?.reason)));
// "Transcribe videos without captions" on this channel (lib/captions/bulk-transcribe.ts): the channel owner's
// minutes pay; admin-api lets a super admin in and audits each start and retry
const transcribeChannel = async (c: Context<Env>) => {
	const id = parse(CaptionJobId, c.req.param('id'));
	const env = c.env as unknown as BulkTranscribeEnv;
	const channel = await loadChannelRecord(env as never, id);
	if (!channel || channel.isDeleted) throw new admin.AdminError(404, 'channel_not_found', 'no such channel');
	if (!(await transcriptionOn(c.env as never))) throw new admin.AdminError(404, 'feature_off', 'transcription is off or not set up');
	return { env, id, channel: { ...channel, id }, who: { actorId: actor(c), admin: true } };
};
const TranscribeStatus = z.object({ jobId: z.string().regex(/^[a-f0-9]{64}$/).optional(), offset: z.coerce.number().int().nonnegative().optional() });
app.get('/channels/:id/transcribe-missing', async (c) => {
	const { env, id } = await transcribeChannel(c);
	const { jobId, offset } = parse(TranscribeStatus, c.req.query());
	const job = await findBulkTranscribe(env, id, jobId);
	if (!job && jobId) throw new admin.AdminError(404, 'job_not_found', 'no such run on this channel');
	return ok(c, { run: job ? await bulkTranscribeRun(env, job, offset) : null });
});
app.get('/channels/:id/transcribe-missing/preview', async (c) => {
	const { env, channel, who } = await transcribeChannel(c);
	const { cursor } = parse(z.object({ cursor: bulkTranscribeCursor.optional() }), c.req.query());
	const preview = await previewBulkTranscribe(env, channel, who, cursor);
	if (!preview) throw new admin.AdminError(503, 'index_rebuilding', 'the video index cannot be read right now');
	return ok(c, { preview });
});
app.post('/channels/:id/transcribe-missing', async (c) => {
	const { env, id, who } = await transcribeChannel(c);
	const { job, existing } = await startBulkTranscribe(env, id, who, parse(bulkTranscribeStart, await body(c)));
	return ok(c, { run: await bulkTranscribeRun(env, job), existing });
});
app.post('/channels/:id/transcribe-missing/:jobId/retry', async (c) => {
	const { env, id, who } = await transcribeChannel(c);
	const job = await findBulkTranscribe(env, id, parse(TranscribeStatus.shape.jobId.unwrap(), c.req.param('jobId')));
	if (!job) throw new admin.AdminError(404, 'job_not_found', 'no such run on this channel');
	const out = await retryBulkTranscribe(env, job, who);
	return ok(c, { run: await bulkTranscribeRun(env, out.job), existing: out.existing });
});
app.post('/channels/:id/suspend', async (c) => ok(c, await admin.suspendChannel(c.env, c.req.param('id'), actor(c), parse(Reason, await body(c)).reason)));
app.post('/channels/:id/unsuspend', async (c) => ok(c, await admin.unsuspendChannel(c.env, c.req.param('id'), actor(c))));
app.post('/channels/:id/transfer', async (c) => {
	const input = parse(
		z.object({
			newOwnerId: z.string().trim().min(1).max(200),
			keepPreviousOwnerAsAdmin: z.boolean().optional(),
			keepContactEmail: z.boolean().optional(),
			officialHandle: z.string().trim().min(1).max(60).optional(),
			anyOfficialHandle: z.boolean().optional(),
			reason: z.string().trim().max(500).optional(),
		}),
		await body(c),
	);
	if (!USER_ID.test(input.newOwnerId)) throw new admin.AdminError(400, 'invalid_new_owner');
	return ok(c, await admin.transferChannel(c.env, c.req.param('id'), input.newOwnerId, actor(c), { keepPreviousOwnerAsAdmin: input.keepPreviousOwnerAsAdmin === true, keepContactEmail: input.keepContactEmail === true, officialHandle: input.officialHandle, anyOfficialHandle: input.anyOfficialHandle === true, reason: input.reason || undefined }));
});
app.post('/channels/:id/handle/take', async (c) => {
	const { handle } = parse(z.object({ handle: z.string().trim().min(1).max(60) }), await body(c));
	return ok(c, await admin.takeOfficialHandle(c.env, c.req.param('id'), handle, actor(c)));
});
app.get('/channels/:id/move-offers', async (c) => ok(c, await channelMoveOffers(c.env as never, c.req.param('id'))));
const execCtxOf = (c: { executionCtx?: { waitUntil(p: Promise<unknown>): void } }) => {
	try {
		return c.executionCtx;
	} catch {
		return undefined;
	}
};
app.get('/channels/:id/team', async (c) => ok(c, await adminChannelTeam(c.env, c.req.param('id'))));
app.post('/channels/:id/team/members', async (c) => {
	const input = parse(z.object({ userId: z.string().trim().min(1).max(200), role: z.enum(['admin', 'editor', 'moderator']) }), await body(c));
	if (!USER_ID.test(input.userId)) throw new admin.AdminError(400, 'invalid_user');
	return ok(c, await adminAddChannelMember(c.env, execCtxOf(c), c.req.param('id'), actor(c), input.userId, input.role));
});
app.put('/channels/:id/team/members/:userId', async (c) => {
	const userId = c.req.param('userId');
	if (!USER_ID.test(userId)) throw new admin.AdminError(400, 'invalid_user');
	const input = parse(z.object({ role: z.enum(['admin', 'editor', 'moderator']) }), await body(c));
	return ok(c, await adminUpdateChannelMemberRole(c.env, execCtxOf(c), c.req.param('id'), actor(c), userId, input.role));
});
app.delete('/channels/:id/team/members/:userId', async (c) => {
	const userId = c.req.param('userId');
	if (!USER_ID.test(userId)) throw new admin.AdminError(400, 'invalid_user');
	return ok(c, await adminRemoveChannelMember(c.env, execCtxOf(c), c.req.param('id'), actor(c), userId));
});
app.delete('/channels/:id/team/invites/:inviteId', async (c) => ok(c, await adminCancelChannelInvite(c.env, execCtxOf(c), c.req.param('id'), actor(c), c.req.param('inviteId'))));
// An admin stops an owner's open channel offer (wiki AUN-CHANNEL-CLAIM §5, CC-D1)
app.post('/channels/:id/move-offers/:offerId/stop', async (c) => {
	try {
		return ok(c, await stopMoveOffer(c.env as never, c.req.param('id'), c.req.param('offerId')));
	} catch (error) {
		if (error instanceof MoveError) throw new admin.AdminError(error.status === 503 ? 409 : (error.status as 400 | 403 | 404 | 409), error.code);
		throw error;
	}
});
app.post('/channels/:id/handle/release', async (c) => ok(c, await admin.releaseChannelHandle(c.env, c.req.param('id'), actor(c))));
app.delete('/channels/:id', async (c) => ok(c, await admin.deleteChannel(c.env, c.req.param('id'), actor(c), parse(Reason, await body(c)).reason)));

// Videos
app.get('/videos', async (c) => ok(c, await listVideos(c.env, parse(VideoQuery, c.req.query()) as never, waitUntilOf(c))));
app.get('/videos/:id', async (c) => ok(c, await admin.videoDetail(c.env, c.req.param('id'))));
app.patch('/videos/:id', async (c) => {
	const edit = parse(VideoEdit, await body(c));
	const saved = await admin.updateVideo(c.env, c.req.param('id'), edit);
	if (edit.tags) inBackground(c as never, 'tag-suggestions', () => recordKeptTags(c.env, c.req.param('id'), edit.tags!, actor(c)));
	return ok(c, saved);
});
app.get('/videos/:id/caption-versions', async (c) => {
	const env = c.env as unknown as CaptionVersionsEnv;
	const rows = await ensureVersions(env, c.req.param('id'));
	const names = await creatorNames(env, rows.map((r) => r.created_by));
	return ok(c, { versions: rows.map((r): AdminCaptionVersion => ({ ...toVersion(r, names), createdById: r.created_by, provider: r.provider, model: r.model })) });
});
// Collaborations (AUN-958, lib/admin/collaborations.ts). They work with the feature off too: a credit must be removable then
app.get('/videos/:id/collaborations', async (c) => ok(c, await itemCollaborations(c.env as never, 'video', c.req.param('id'), c.req.query('cursor'))));
app.get('/live/streams/:id/collaborations', async (c) => ok(c, await itemCollaborations(c.env as never, 'stream', c.req.param('id'), c.req.query('cursor'))));
app.get('/channels/:id/collaborations', async (c) => ok(c, await channelCollaborationsForAdmin(c.env as never, c.req.param('id'), c.req.query('cursor'))));
for (const [path, kind] of [['/videos/:id/collaborations/:collaborationId/remove', 'video'], ['/live/streams/:id/collaborations/:collaborationId/remove', 'stream']] as const) {
	app.post(path, async (c) => {
		const { reason } = parse(z.object({ reason: z.string().trim().min(COLLABORATION_REMOVE_REASON.min).max(COLLABORATION_REMOVE_REASON.max).optional() }).strict(), await body(c));
		const collaborationId = c.req.param('collaborationId') ?? '';
		const ended = await endCollaborationByTeam(c.env as never, { kind, itemId: c.req.param('id') ?? '', id: collaborationId, actorId: actor(c), reason: reason ?? null });
		// Both channels are told after the answer; the sweep has whatever this misses
		inBackground(c as never, 'collaboration-notices', () => sendCollaborationNotices(c.env as never, { collaborationId }, executionCtxOf(c)));
		return ok(c, ended);
	});
}
app.post('/videos/:id/thumbnail', async (c) => {
	const form = await c.req.parseBody();
	const file = checkImage(form.photo);
	await checkThumbnailShapeFor(c.env as never, c.req.param('id'), file);
	// In the video's own folder, so its purge erases it (lib/admin/purgeCopies.ts)
	const url = await storeImage(c.env, file, 'thumbnail', videoThumbnailFolder(c.req.param('id')).slice(0, -1));
	return ok(c, await admin.updateVideo(c.env, c.req.param('id'), { thumbnailUrl: url }));
});
app.post('/videos/:id/move', async (c) => {
	const { channelId } = parse(z.object({ channelId: z.string().min(1).max(200) }), await body(c));
	return ok(c, await admin.moveVideo(c.env, c.req.param('id'), channelId, actor(c)));
});
app.post('/videos/:id/unpublish', async (c) => ok(c, await admin.setVideoPublished(c.env, c.req.param('id'), false, actor(c))));
app.post('/videos/:id/republish', async (c) => ok(c, await admin.setVideoPublished(c.env, c.req.param('id'), true, actor(c))));
app.post('/videos/:id/reprocess', async (c) => ok(c, await admin.reprocessVideo(c.env, c.req.param('id'))));
const RevokeDownloadsBody = z
	.object({
		eventId: z
			.string()
			.trim()
			.regex(/^[A-Za-z0-9:_-]{1,160}$/)
			.optional(),
		actionId: z
			.string()
			.trim()
			.regex(/^[A-Za-z0-9_-]{1,120}$/)
			.optional(),
		reason: z.string().max(1000).optional(),
	})
	.strict();
app.post('/videos/:id/revoke-downloads', async (c) => {
	const input = parse(RevokeDownloadsBody, await body(c));
	const eventId = input.eventId ?? `admin:${input.actionId ?? crypto.randomUUID()}`;
	const waitUntil = waitUntilOf(c);
	return ok(
		c,
		await revokeVideoDownloads(
			c.env as unknown as DownloadRevokeEnv,
			{ videoId: c.req.param('id'), eventId, actorId: actor(c), reason: input.reason },
			waitUntil && { waitUntil },
		),
	);
});
app.delete('/videos/:id', async (c) => ok(c, await admin.deleteVideo(c.env, c.req.param('id'), actor(c), parse(Reason, await body(c)).reason)));

// Comments, playlists, community posts
app.get('/comments', async (c) => ok(c, await listComments(c.env, parse(CommentQuery, c.req.query()), waitUntilOf(c))));
app.delete('/videos/:videoId/comments/:commentId', async (c) => {
	const { deletion } = await admin.deleteComment(c.env, c.req.param('videoId'), c.req.param('commentId'), actor(c), parse(Reason, await body(c)).reason);
	return ok(c, { deleted: true, deletion });
});
app.get('/playlists', async (c) => ok(c, await admin.listPlaylists(c.env, parse(CursorQuery, c.req.query()))));
app.delete('/playlists/:id', async (c) => {
	const { deletion } = await admin.deletePlaylist(c.env, c.req.param('id'), actor(c), parse(Reason, await body(c)).reason);
	return ok(c, { deleted: true, deletion });
});
app.get('/posts', async (c) => ok(c, await admin.listPosts(c.env, parse(CursorQuery, c.req.query()))));
app.delete('/posts/:channelId/:postId', async (c) => {
	const { deletion } = await admin.deletePost(c.env, c.req.param('channelId'), c.req.param('postId'), actor(c), parse(Reason, await body(c)).reason);
	return ok(c, { deleted: true, deletion });
});

// Users (videos profiles)
app.get('/users', async (c) => {
	const query = parse(UserQuery, c.req.query());
	const page = await listUsers(c.env, query as never, waitUntilOf(c));
	// The Users list carries each user's creator tier (the old Creators page); pickers (noTotal) do not need it
	return ok(c, query.noTotal ? page : await withCreatorInfo(c.env as never, page));
});
app.get('/users/search', async (c) => ok(c, await searchUsers(c.env, parse(UserSearchQuery, c.req.query()) as never)));
// Invited creators (docs/admin/INVITES.md): who has an email, the invited user's
// profile (create-only) and channels made for them
app.get('/accounts', async (c) => ok(c, await lookupAccount(c.env, c.req.query('email') ?? '')));
app.post('/users/provision', async (c) => {
	const input = parse(z.object({ userId: z.string().min(1).max(64), email: z.string().trim().email().max(254), displayName: z.string().max(100).nullable().optional() }), await body(c));
	return ok(c, await provisionProfile(c.env, input as { userId: string; email: string; displayName?: string | null }));
});
app.get('/users/:id', async (c) => ok(c, await admin.userDetail(c.env, c.req.param('id'))));
app.post('/users/:id/channels', async (c) => {
	const input = parse(
		z
			.object({
				name: z.string().trim().min(1).max(100).optional(),
				nameLocalized: requiredLocalizedPair(100),
				handle: z.string().trim().max(60).nullable().optional(),
				description: z.string().max(5000).nullable().optional(),
				descriptionLocalized: optionalLocalizedPair(5000).nullable().optional(),
			})
			.refine((v) => !v.name || v.name === v.nameLocalized.en, {
				message: 'name must match nameLocalized.en',
				path: ['name'],
			})
			.refine((v) => !v.description?.trim() || !v.descriptionLocalized?.en || v.description.trim() === v.descriptionLocalized.en, {
				message: 'description must match descriptionLocalized.en',
				path: ['description'],
			}),
		await body(c),
	);
	return ok(c, { channel: await createChannelFor(c.env, c.req.param('id'), input) });
});
// Admin Tools bulk import (wiki TOOLS-ADMIN TA-5): the normal initiate for any channel, owned by the
// channel's owner and uploaded by the acting admin, without the tier gate, upload counters, draft limit
// or edge limiter (admin-api checked imports:manage and audits every call). Processing, review,
// captions and categories are the same as any upload. The TUS session belongs to the admin, whose
// Admin Tools token then uploads to /api/videos/tus.
const AdminImportInitiate = InitiateBodySchema.omit({ youtubeImport: true }).extend({
	// No cap: an imported title is kept whole and flagged for review when it is over it (lib/videoTitle.ts)
	title: z.string(),
	titleLocalized: z.record(z.string(), z.string()).optional(),
	channelId: z.string().min(1).max(200),
	/** The whole file's SHA-256 as the importer read it: the transcode refuses other bytes (media container) */
	sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
	/** The import item's video, when it has one: the file goes on with it while it can */
	videoId: z.string().min(1).max(128).optional(),
});
const importingAdmin = (c: Context<Env>) => {
	const adminId = c.req.header('X-Admin-Actor') ?? '';
	if (!/^usr_[A-Za-z0-9]{8,64}$/.test(adminId)) throw new admin.AdminError(400, 'invalid_request', 'X-Admin-Actor must be the importing admin\'s user id');
	return adminId;
};
const importVideo = async (c: Context<Env>) => {
	const video = await new R2Repository<VideoObject & { isDeleted?: boolean }>(c.env.videos as R2Bucket).getObject(c.req.param('videoId') ?? '');
	if (!video || video.isDeleted) throw new admin.AdminError(404, 'video_not_found', 'No such video');
	return video;
};
const captionLanguage = (language: string) => {
	if (!new SubtitleService().validateLanguage(language)) throw new admin.AdminError(400, 'unsupported_language', `Unsupported language ${language}`);
	return language;
};
app.post('/import/title-suggestion', bodyLimit({ maxSize: TITLE_REQUEST_BYTES }), async (c) => {
	const adminId = importingAdmin(c);
	const input = await body(c) as { excerpt?: unknown; videoId?: unknown; channelId?: unknown };
	const env = c.env as unknown as InlineTranslateEnv;
	const excerpt = input?.excerpt;
	if (typeof input?.videoId === 'string' && typeof input.channelId === 'string') {
		const video = await new R2Repository<VideoObject>(c.env.videos as R2Bucket).getObject(input.videoId);
		if (!video || video.isDeleted || video.channelId !== input.channelId) throw new admin.AdminError(404, 'video_not_found');
		if (!hasOnlyPlaceholderTitles(video.title, video.titleLocalized)) throw new admin.AdminError(409, 'title_changed');
		const subtitles = c.env.subtitles as R2Bucket | undefined;
		if (subtitles) {
			const scope = `staff:${adminId}`;
			const saved = await readVideoTitleSuggestion(subtitles, video.id, async () => null);
			const pair = saved && 'suggestion' in saved ? parseTitleSuggestion(saved.suggestion) : null;
			if (pair) return ok(c, pair);
			const source = excerpt ? { excerpt, hasCaptions: false } : await titleCaptionSource(subtitles, video.id);
			const answer = await suggestCaptionTitle(env, scope, source.excerpt, { hasCaptions: source.hasCaptions });
			const stored = await saveVideoTitleSuggestion(subtitles, video.id, answer);
			// Tools needs both titles. Its answer can be reviewed separately from a dismissed or partial Studio review.
			return ok(c, ('suggestion' in stored && parseTitleSuggestion(stored.suggestion)) || answer);
		}
	}
	return ok(c, await suggestCaptionTitle(env, `staff:${adminId}`, excerpt ?? ''));
});

app.get('/import/videos/:videoId/placeholder-title', async (c) => {
	const video = await importVideo(c);
	if (video.channelId !== c.req.query('channelId')) throw new admin.AdminError(404, 'video_not_found');
	const eligible = hasOnlyPlaceholderTitles(video.title, video.titleLocalized);
	return ok(c, { title: eligible ? video.title : null, snapshot: eligible ? placeholderTitleSnapshot(video) : null });
});

app.post('/import/videos/:videoId/placeholder-title', async (c) => {
	importingAdmin(c);
	const { expected, snapshot, channelId, ar, en } = parse(z.object({
		expected: z.string().min(1).max(5000), snapshot: z.string().min(1).max(5000), channelId: z.string().min(1).max(200),
		ar: z.string().max(TITLE_SUGGESTION_MAX), en: z.string().max(TITLE_SUGGESTION_MAX),
	}).strict(), await body(c));
	const pair = parseTitleSuggestion({ ar, en });
	if (!pair) throw new admin.AdminError(400, 'invalid_title');
	await admin.updateVideo(c.env, c.req.param('videoId'), { title: pair.en, titleLocalized: { ...pair } }, { channelId, expected, snapshot });
	return ok(c, { updated: true });
});

app.post('/import/initiate', async (c) => {
	const adminId = importingAdmin(c);
	const { channelId, sha256, videoId, ...input } = parse(AdminImportInitiate, await body(c));
	const channel = await loadChannelRecord(c.env as never, channelId);
	if (!channel?.userId || channel.isDeleted) throw new admin.AdminError(404, 'channel_not_found', 'No such channel');
	if (channel.isSuspended) throw new admin.AdminError(409, 'channel_suspended', 'The channel is suspended');
	const ownerId = channel.userId;
	return initiateUpload(
		c as never,
		{ userId: adminId, roles: null, channelId, ownerId, ...(ownerId !== adminId ? { uploadedBy: adminId } : {}), adminImport: true, ...(sha256 ? { sourceSha256: sha256 } : {}), ...(videoId ? { continueVideoId: videoId } : {}) },
		input as InitiateBody,
	);
});
// Admin Tools sidecars (wiki TOOLS-ADMIN TA-6): captions, chapters, thumbnail, playlist and publish date
// for an imported video, attached by the queued job 'import.attach' (lib/admin/importAttach.ts)
app.post('/import/videos/:videoId/sidecars', async (c) => {
	const videoId = c.req.param('videoId');
	const video = await new R2Repository<{ isDeleted?: boolean }>(c.env.videos as R2Bucket).getObject(videoId);
	if (!video || video.isDeleted) throw new admin.AdminError(404, 'video_not_found', 'No such video');
	const checked = validateSidecars(await body(c));
	if (checked.ok === false) throw new admin.AdminError(400, 'invalid_request', checked.error);
	return ok(c, await stageImportSidecars(c.env as unknown as AttachEnv, videoId, checked.value, actor(c)));
});

app.post('/import/videos/:videoId/existing-sidecar', async (c) => {
	const adminId = importingAdmin(c);
	const video = await importVideo(c);
	const input = parse(z.object({
		operationId: z.string().regex(/^[a-f0-9]{32}$/),
		channelId: z.string().min(1),
		captions: z.array(z.unknown()).length(1).optional(),
		thumbnail: z.unknown().optional(),
		publishAt: z.string().max(40).optional(),
	}).strict(), await body(c));
	if (video.channelId !== input.channelId) throw new admin.AdminError(404, 'video_not_found', 'The video is no longer in the channel');
	if ([input.captions, input.thumbnail, input.publishAt].filter((part) => part !== undefined).length !== 1) throw new admin.AdminError(400, 'invalid_request', 'Send one caption, one thumbnail or one date');
	const checked = validateSidecars(input);
	if (checked.ok === false) {
		if (checked.code) throw new admin.AdminError(422, checked.code, checked.error);
		throw new admin.AdminError(400, 'invalid_request', checked.error);
	}
	if (checked.value.publishAt) {
		const at = Date.parse(checked.value.publishAt);
		if (at > Date.now() || at < FIRST_ORIGINAL_DATE) throw new admin.AdminError(422, 'invalid_date', 'An original publish date is between 14 February 2005 and now');
		const outcome = await attachExistingDate(c.env as unknown as AttachEnv, video, checked.value.publishAt);
		if (outcome === 'video_gone') throw new admin.AdminError(404, 'video_not_found', 'The video is no longer in the channel');
		return ok(c, { outcome });
	}
	const part = checked.value.captions?.[0];
	const result = await attachExistingSidecar(c.env as unknown as AttachEnv, video, part ? { caption: part } : { thumbnail: checked.value.thumbnail! }, input.operationId, adminId);
	if (typeof result === 'object') throw new admin.AdminError(422, result.outcome, result.detail);
	switch (result) {
		case 'video_gone': throw new admin.AdminError(404, 'video_not_found', 'The video is no longer in the channel');
		case 'processing': throw new admin.AdminError(503, 'video_processing', 'The video needs to finish processing before its thumbnail can be added');
		default: return ok(c, existingSidecarReply(result));
	}
});
const importAudioInput = z.object({
	channelId: z.string().min(1),
	language: z.string().max(35),
	sha256: z.string().regex(/^[a-f0-9]{64}$/),
	bytes: z.number().int().positive().max(AUDIO_TRACK_MAX_BYTES),
	fileName: z.string().max(120),
}).strict();

async function importAudioVideo(c: Context<Env>, channelId: string) {
	importingAdmin(c);
	const video = (await importVideo(c)) as Omit<VideoObject, 'audioTracks'> & { audioTracks?: AudioTrack[] };
	if (video.channelId !== channelId) throw new admin.AdminError(404, 'video_not_found', 'The video is no longer in the channel');
	return video;
}

async function importAudioReply(c: Context<Env>, run: () => Promise<unknown>) {
	try {
		return ok(c, await run());
	} catch (error) {
		if (error instanceof AudioTrackError) return apiError(c, error.status, error.code, { error: error.message, ...error.extra });
		throw error;
	}
}

app.get('/import/videos/:videoId/audio-tracks', (c) => importAudioReply(c, async () => {
	const video = await importAudioVideo(c, c.req.query('channelId') ?? '');
	const env = c.env as unknown as AudioTracksEnv;
	if (!env.TRANSCODE_QUEUE || !env.MEDIA_ORIGINALS || (await trackAllowance(env, video, video.userId)).limit <= 0)
		throw new admin.AdminError(404, 'feature_off', 'Audio tracks are off for this video');
	const language = importAudioTrackLanguage(c.req.query('language'));
	if (!language) throw new admin.AdminError(400, 'invalid_track', 'Use a valid language tag');
	const original = video.audioTracks?.find((track) => track.kind === 'original')?.language ?? video.language;
	if (original?.toLowerCase() === language.toLowerCase()) throw new admin.AdminError(409, 'dub_matches_original');
	if (video.uploadStatus !== 'ready' || videoSeconds(video) <= 0) throw new admin.AdminError(409, 'video_not_ready');
	return { ready: true };
}));

app.post('/import/videos/:videoId/audio-tracks', (c) => importAudioReply(c, async () => {
	const input = parse(importAudioInput, await body(c));
	const video = await importAudioVideo(c, input.channelId);
	const env = c.env as unknown as AudioTracksEnv;
	const language = importAudioTrackLanguage(input.language);
	if (!language) throw new admin.AdminError(400, 'invalid_track', 'Use a valid language tag');
	const { track } = await addTrack(env, undefined, {
		video,
		userId: video.userId,
		body: { language, kind: 'dub', source: { type: 'upload', bytes: input.bytes, fileName: input.fileName } },
		importSha256: input.sha256,
	});
	const offset = track.status === 'uploading' && track.source.type === 'upload'
		? await storedBytes(env, video.id, track.id, track.source.uploadId)
		: input.bytes;
	return { trackId: track.id, offset };
}));

async function importedAudio(c: Context<Env>) {
	const video = await importAudioVideo(c, c.req.query('channelId') ?? '');
	const env = c.env as unknown as AudioTracksEnv;
	if (!env.TRANSCODE_QUEUE || !env.MEDIA_ORIGINALS || (await trackAllowance(env, video, video.userId)).limit <= 0)
		throw new admin.AdminError(404, 'feature_off', 'Audio tracks are off for this video');
	const track = video.audioTracks?.find((entry) => entry.id === c.req.param('trackId') && entry.importSha256);
	if (!track || track.source.type !== 'upload') throw new admin.AdminError(404, 'track_not_found', 'No such imported track');
	return { video, env, track, source: track.source };
}

app.put('/import/videos/:videoId/audio-tracks/:trackId/upload', (c) => importAudioReply(c, async () => {
	const { video, env, track, source } = await importedAudio(c);
	if (track.status !== 'uploading') return { offset: source.bytes };
	const offset = c.req.query('offset') ?? '';
	const length = c.req.header('content-length') ?? '';
	const chunk = c.req.raw.body;
	if (!chunk || !/^\d{1,10}$/.test(offset) || !/^\d{1,8}$/.test(length)) {
		throw new admin.AdminError(400, 'invalid_request', 'Supply an offset and a chunk with Content-Length');
	}
	return { offset: await writeChunk(env, video, track.id, Number(offset), Number(length), chunk) };
}));

app.post('/import/videos/:videoId/audio-tracks/:trackId/complete', (c) => importAudioReply(c, async () => {
	const { video, env, track, source } = await importedAudio(c);
	if (track.status === 'uploading' && await storedBytes(env, video.id, track.id, source.uploadId) !== source.bytes)
		throw new admin.AdminError(409, 'upload_incomplete', 'Part of the file is missing');
	const submitted = await queueTrackJob(env, undefined, video.id, track.id, new Date(), true);
	return { status: submitted.status };
}));

// Admin Tools transcript (TA-7): made on the admin's computer, Quran spans already references (QF
// terms: never the words). The same claim job as desktop Studio makes it a new caption version; requestedBy
// is the admin. `replace` from older tools is ignored.
const ImportTranscript = z.object({
	segments: z.array(OnDeviceSegmentSchema),
	engine: z.object({ provider: z.string(), model: z.string().optional() }),
	requestId: z.string().regex(CAPTION_REQUEST_ID).optional(),
	replace: z.boolean().optional(),
});
app.post('/import/videos/:videoId/captions/:language/transcript', async (c) => {
	const adminId = importingAdmin(c);
	const video = await importVideo(c);
	const language = captionLanguage(c.req.param('language'));
	const input = parse(ImportTranscript, await body(c));
	const out = await submitOnDeviceTranscript(c.env as never, { videoId: video.id, language, segments: input.segments, engine: input.engine, requestId: input.requestId, requestedBy: adminId });
	if (out.ok === false) {
		const { ok: _ok, status, error, ...detail } = out;
		return c.json({ success: false, code: error, error, ...detail }, status);
	}
	return ok(c, { status: 'queued', segments: out.segments, versionId: out.versionId, number: out.number });
});
// Admin Tools translations (TA-7) of one of the video's versions (`sourceVersionId`, else what viewers
// see in sourceLanguage, else its newest): one caption job and one new version per language, no caption
// minutes (an admin import). Quran stays references, rendered in the channel's edition.
// The languages asked for, then the admin's automatic languages; at most the per-video language cap
// (admin › Captions & translation), checked again per language with what the video already has.
const ImportTranslations = z.object({
	sourceLanguage: z.string().min(2).max(35),
	languages: z.array(z.string().min(2).max(12)).min(1).max(CAPTION_MAX_LANGUAGES_PER_VIDEO_BOUNDS.max),
	sourceVersionId: z.string().max(64).optional(),
	requestId: z.string().regex(CAPTION_REQUEST_ID).optional(),
	replace: z.boolean().optional(),
});
/** "Version 3" of the version a job makes. */
const versionNumber = async (env: CaptionVersionsEnv, job: { videoId: string; versionId?: string | null }) => {
	const row = job.versionId ? await versionRow(env, job.videoId, job.versionId) : null;
	return row ? { number: Number(row.number) } : {};
};
app.post('/import/videos/:videoId/translations', async (c) => {
	const adminId = importingAdmin(c);
	const video = await importVideo(c);
	const input = parse(ImportTranslations, await body(c));
	const sourceLanguage = normalizeSubtitleLanguage(input.sourceLanguage);
	if (!sourceLanguage) throw new admin.AdminError(400, 'unsupported_language', 'Invalid caption source language');
	const settings = await readCaptionSettings(c.env as never);
	const asked = [...new Set(input.languages)];
	if (asked.length > settings.translation.maxLanguagesPerVideo) {
		return apiError(c, 400, 'language_cap', { max: settings.translation.maxLanguagesPerVideo });
	}
	const results: Array<{ language: string; jobId?: string; versionId?: string | null; status?: string; existing?: boolean; source?: string | null; number?: number; error?: string; automatic?: boolean }> = [];
	const automatic = autoTranslateLanguages(settings).filter((l) => l !== sourceLanguage.split('-')[0] && !asked.includes(l));
	for (const language of [...asked, ...automatic]) {
		try {
			captionLanguage(language);
			const out = await requestTranslationJob(c.env as never, { video, userId: adminId, roles: null, sourceLanguage, language, sourceVersionId: input.sourceVersionId, requestId: input.requestId, waive: true, origin: 'import' });
			// Waived jobs never meet the minutes check, so a refusal cannot come back here
			const auto = automatic.includes(language) ? { automatic: true } : {};
			if ('job' in out) results.push({ language, jobId: out.job.id, versionId: out.job.versionId, ...(await versionNumber(c.env as never, out.job)), status: out.job.status, existing: out.existing, source: out.job.source, ...auto });
			else results.push({ language, error: out.refused, ...auto });
		} catch (error) {
			if (error instanceof CaptionJobHttpError) results.push({ language, error: error.code });
			else if (error instanceof admin.AdminError) results.push({ language, error: 'unsupported_language' });
			else throw error;
		}
	}
	return ok(c, { results });
});
// Admin Tools renditions (TA-12): HLS rungs encoded on the admin's computer with the server's ladder,
// staged before the original upload completes, then verified by the first transcode like desktop
// Studio's (lib/media/prebuiltUploads.ts). The video is the channel owner's, so the public routes'
// owner check would refuse the admin; admin-api checked imports:manage and audits each staging.
const importReply = (c: Context<Env>, out: PrebuiltOutcome) => {
	if (out.status === 204) return c.body(null, 204);
	if ('error' in out) return c.json({ success: false, code: out.error, error: out.error, ...(out.detail ?? {}) }, out.status);
	return c.json({ success: true, result: out.data }, out.status);
};
const prebuiltEnv = (c: Context<Env>) => c.env as unknown as PrebuiltEnv;
const ImportRenditions = z.object({
	rungs: z.array(z.string().max(16)).min(1).max(8),
	files: z.array(z.object({ path: z.string().max(200), bytes: z.number().int().nonnegative() })).min(1).max(PREBUILT_LIMITS.maxFiles),
	encoder: z.string().max(120).optional(),
});
app.post('/import/videos/:videoId/renditions', async (c) => {
	const adminId = importingAdmin(c);
	const video = (await importVideo(c)) as WithPrebuilt;
	return importReply(c, await stageRenditions(prebuiltEnv(c), video, parse(ImportRenditions, await body(c)) as StagePlan, adminId));
});
app.put('/import/videos/:videoId/renditions/:stagingId/files/:rung/:file', async (c) => {
	try {
		const video = (await importVideo(c)) as WithPrebuilt;
		const result = await putRenditionFile(prebuiltEnv(c), video, { stagingId: c.req.param('stagingId'), rung: c.req.param('rung'), name: c.req.param('file'), part: c.req.query('part'), contentLength: c.req.header('content-length'), body: c.req.raw.body });
		if ('error' in result && result.error === 'storage_unavailable') c.header('X-Import-Failure-Hop', 'r2');
		return importReply(c, result);
	} catch (error) {
		if (error instanceof Error && error.name === 'TimeoutError') {
			return apiError(c, 503, 'busy', undefined, { 'X-Import-Failure-Hop': 'timeout', 'X-Error-Expected': 'busy', 'Retry-After': String(STORAGE_BUSY_RETRY_AFTER_S) });
		}
		if (isTransientStorageError(error)) c.header('X-Import-Failure-Hop', 'r2');
		throw error;
	}
});
app.post('/import/videos/:videoId/renditions/:stagingId/complete', async (c) => importReply(c, await completeRenditions(prebuiltEnv(c), (await importVideo(c)) as WithPrebuilt, c.req.param('stagingId'))));
app.delete('/import/videos/:videoId/renditions/:stagingId', async (c) => importReply(c, await cancelRenditions(prebuiltEnv(c), (await importVideo(c)) as WithPrebuilt, c.req.param('stagingId'))));
/** Whether R2 transcodes this channel's new uploads: only then are renditions worth encoding (r2-delivery.ts). */
const channelTakesRenditions = async (c: Context<Env>, channelId: string | undefined) => ingestTargets(await readMediaSettings(c.env as never), channelId).includes('r2');
// The Quran matcher's index for Admin Tools (TA-13): 503 quran_index_unavailable while there is no fresh copy
app.get('/import/quran-index', async (c) => {
	const out = await readQuranIndex(c.env.MEDIA_PRIVATE as never);
	if (!out) return c.json({ success: false, code: 'quran_index_unavailable', error: 'The Quran index is not available right now' }, 503);
	return ok(c, out);
});
// Tags while an admin reviews an import: what the channel's own editors get from
// /api/channels/:channelId/tag-… (lib/tags); admin-api checked imports:manage
async function importChannel(c: Context<Env>): Promise<string> {
	const channelId = c.req.param('channelId') ?? '';
	const channel = await loadChannelRecord(c.env as never, channelId);
	if (!channel || channel.isDeleted) throw new admin.AdminError(404, 'channel_not_found');
	return channelId;
}
app.get('/import/channels/:channelId/tag-suggestions', async (c) => {
	const { q, limit } = parse(z.object({ q: z.string().max(200).default(''), limit: z.coerce.number().int().min(1).max(50).default(20) }), c.req.query());
	return ok(c, { suggestions: await suggestWhileTyping(c.env as never, await importChannel(c), q, limit) });
});
app.post('/import/channels/:channelId/tag-suggestions', async (c) => {
	const adminId = importingAdmin(c);
	const request = parse(FromVideoBody, await body(c));
	const found = await tagsFromVideo(c.env as never, { channelId: await importChannel(c), userId: adminId, staff: true }, request);
	if (!found) throw new admin.AdminError(404, 'video_not_found');
	return ok(c, found);
});
app.post('/import/channels/:channelId/tag-counterparts', async (c) => {
	const adminId = importingAdmin(c);
	const { tags } = parse(CounterpartsBody, await body(c));
	await importChannel(c);
	return ok(c, { counterparts: await tagCounterparts(c.env as never, adminId, tags, executionCtxOf(c), STAFF_TAG_TRANSLATE_DAILY_ITEMS) });
});
// Every video of the channel with what is known of its file, and the hashes of originals (lib/admin/channelVideos.ts)
const ChannelVideosQuery = z.object({
	after: z.string().regex(/^[A-Za-z0-9_-]{0,200}$/).default(''),
	limit: z.coerce.number().int().min(1).max(CHANNEL_VIDEOS_MAX).default(CHANNEL_VIDEOS_MAX),
});
app.get('/import/channels/:channelId/videos', async (c) => {
	const { after, limit } = parse(ChannelVideosQuery, c.req.query());
	return ok(c, await channelVideos(c.env as unknown as ChannelVideosEnv, await importChannel(c), after, limit));
});
app.post('/import/channels/:channelId/edge-hashes', async (c) => {
	const adminId = importingAdmin(c);
	const { videoIds } = parse(z.object({ videoIds: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,200}$/)).min(1).max(CHANNEL_VIDEOS_MAX) }).strict(), await body(c));
	return ok(c, await askForEdgeHashes(c.env as unknown as ChannelVideosEnv, await importChannel(c), videoIds, adminId));
});
app.get('/import/channels/:channelId/delivery', async (c) => ok(c, { takesRenditions: await channelTakesRenditions(c, c.req.param('channelId')) }));
// What the server did with an imported video's renditions, for the app's queue and log: still staged,
// used as they were, or encoded again and why (PREBUILT_REJECTIONS)
app.get('/import/videos/:videoId/delivery', async (c) => {
	const video = (await importVideo(c)) as WithPrebuilt & { channelId?: string; media?: VideoMediaProviders };
	const takesRenditions = video.media ? !!video.media.providers.r2 : await channelTakesRenditions(c, video.channelId);
	const r2 = video.r2;
	return ok(c, {
		takesRenditions,
		staging: video.prebuilt ?? null,
		r2: r2 ? { status: r2.status, ...(r2.progress !== undefined ? { progress: r2.progress } : {}), ...(r2.error ? { error: r2.error } : {}), ...(r2.result?.prebuilt ? { prebuilt: r2.result.prebuilt } : {}) } : null,
	});
});
// The Imports view (TA-8): what became of one page of a batch's files (video, sidecars, captions)
const ImportStatusBody = z.object({
	items: z
		.array(z.object({ videoId: z.string().min(1).max(200), attachJobId: z.string().min(1).max(64).nullable().optional() }))
		.max(ADMIN_IMPORT_PAGE_SIZE),
	videoOnly: z.boolean().optional(),
});
app.post('/import/status', async (c) => {
	const { items, videoOnly } = parse(ImportStatusBody, await body(c));
	return ok(c, { items: await importStatus(c.env as unknown as ImportStatusEnv, items, { videoOnly }) });
});
// Original publish dates of videos that are already imported (lib/admin/originalDates.ts)
const originalDates = async (c: Context<Env>, run: (env: OriginalDatesEnv) => Promise<unknown>, status: 200 | 202 = 200) => {
	try {
		return c.json({ success: true, result: await run(c.env as unknown as OriginalDatesEnv) }, status);
	} catch (error) {
		if (error instanceof OriginalDatesError) throw new admin.AdminError(error.status, error.code, error.message);
		throw error;
	}
};
const ContentId = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);
const OriginalDatesCheckBody = z.object({
	channelId: ContentId,
	batchId: z.string().uuid().nullable(),
	videos: z.array(z.object({ videoId: ContentId, date: z.string().max(40).nullable() }).strict()).max(ORIGINAL_DATES_MAX_VIDEOS),
}).strict();
const OriginalDatesQuery = z.object({
	channelId: ContentId,
	batchId: z.string().uuid().optional(),
	list: z.enum(ORIGINAL_DATE_LISTS).optional(),
	offset: z.coerce.number().int().min(0).max(ORIGINAL_DATES_MAX_VIDEOS).optional(),
	limit: z.coerce.number().int().min(1).max(100).optional(),
});
app.get('/import/original-dates', (c) => {
	const query = parse(OriginalDatesQuery, c.req.query());
	return originalDates(c, (env) => readOriginalDates(env, { ...query, batchId: query.batchId ?? null }));
});
app.post('/import/original-dates', async (c) => {
	const input = parse(OriginalDatesCheckBody, await body(c));
	return originalDates(c, async (env) => ({ run: await startOriginalDatesCheck(env, input as OriginalDatesInput, actor(c)) }), 202);
});
app.post('/import/original-dates/:runId/apply', async (c) => {
	const { includeChosen } = parse(z.object({ includeChosen: z.boolean() }).strict(), await body(c));
	return originalDates(c, async (env) => ({ run: await continueOriginalDates(env, parse(z.string().uuid(), c.req.param('runId')), 'apply', includeChosen, actor(c)) }), 202);
});
app.post('/import/original-dates/:runId/undo', (c) =>
	originalDates(c, async (env) => ({ run: await continueOriginalDates(env, parse(z.string().uuid(), c.req.param('runId')), 'undo', false, actor(c)) }), 202));
// Social import sources (wiki TOOLS-ADMIN TA-9): routers/importSources.router.ts
app.route('/import/sources', importSourcesRouter as never);
// The Errors page's Retry on an attach job that gave up (admin-api lib/errors-actions.ts)
app.post('/import/attach/retry', async (c) => {
	const { jobId } = parse(z.object({ jobId: z.string().min(1).max(64) }), await body(c));
	const job = await getAdminJob(c.env as never, jobId);
	if (!job || job.kind !== IMPORT_ATTACH_JOB_KIND) throw new admin.AdminError(404, 'job_not_found', 'No such attach job');
	const retried = await retryAdminJob(c.env as never, jobId);
	return ok(c, { status: retried?.status ?? job.status });
});
// The Errors page's Retry on an admin job that failed for good (lib/admin/jobs.ts flagAdminJobFailed). admin-api
// checks the permissions of the kind in the body; the kind must be the job's own, and kinds only super admins
// may run again are never retried from here.
app.post('/jobs/retry', async (c) => {
	const { jobId, kind } = parse(z.object({ jobId: z.string().min(1).max(64), kind: z.string().min(1).max(64) }), await body(c));
	const job = await getAdminJob(c.env as never, jobId);
	if (!job) throw new admin.AdminError(404, 'job_not_found', 'No such job');
	if (job.kind !== kind) throw new admin.AdminError(409, 'job_kind_mismatch', 'The job is not of that kind');
	if (ERRORS_RETRY_SUPER_ADMIN_KINDS.has(job.kind)) throw new admin.AdminError(403, 'forbidden', 'Only super admins retry this job, from the Jobs page');
	if (job.status !== 'failed') return ok(c, { status: job.status });
	const retried = await retryAdminJob(c.env as never, jobId);
	return ok(c, { status: retried?.status ?? job.status });
});
app.patch('/users/:id', async (c) => ok(c, await admin.updateUser(c.env, c.req.param('id'), parse(UserEdit, await body(c)))));
app.post('/users/:id/ban', async (c) => ok(c, await admin.banUser(c.env, c.req.param('id'), actor(c), parse(Reason, await body(c)).reason)));
app.post('/users/:id/unban', async (c) => ok(c, await admin.unbanUser(c.env, c.req.param('id'), actor(c))));
app.post('/users/:id/delete-data', async (c) => ok(c, await admin.deleteUserData(c.env, c.req.param('id'), actor(c), parse(Reason, await body(c)).reason)));
// A revoked invite's data once auth purged its account (#716); called by admin-api's trash cleanup only
app.post('/users/:id/erase-revoked-invite', async (c) => ok(c, await admin.eraseRevokedInviteUser(c.env, c.req.param('id'), actor(c))));
// Account notices (warn-user): the in-app notice, and what an account email needs (admin-api sends it)
app.post('/users/:id/account-notices', async (c) => ok(c, await accountNotice(c.env as never, c.req.param('id'), parse(AccountNoticeBody, await body(c)) as AccountNoticeRequest)));
// The same without the address: no account lookup, so it answers while Auth cannot be read
app.get('/users/:id/email-settings', async (c) => ok(c, await accountEmailSettings(c.env as never, c.req.param('id'))));
app.get('/users/:id/account-email', async (c) => ok(c, await accountEmailContact(c.env as never, c.req.param('id'))));

// Soft deletes (lib/admin/deletions.ts): "Recently deleted", restore, "Delete permanently now"
const DeletionQuery = z.object({
	kind: z.string().refine(isDeletionKind, 'unknown kind').optional(),
	cursor: z.string().max(400).optional(),
	pageSize: z.coerce.number().int().min(1).max(100).optional(),
});
const deletionKind = (c: Context<Env>) => {
	const kind = c.req.param('kind') ?? '';
	if (!isDeletionKind(kind)) throw new admin.AdminError(404, 'deletion_not_found');
	return kind;
};
app.get('/deletions', async (c) => {
	const query = parse(DeletionQuery, c.req.query());
	return ok(c, await listDeletions(c.env.SEARCH_DB as never, { kind: query.kind as never, cursor: query.cursor, pageSize: query.pageSize }));
});
app.post('/deletions/:kind/:id/restore', async (c) => ok(c, await admin.restoreDeletion(c.env, deletionKind(c), c.req.param('id'), actor(c))));
app.post('/deletions/:kind/:id/purge', async (c) => ok(c, { deletion: await admin.requestDeletionPurge(c.env, deletionKind(c), c.req.param('id'), actor(c)) }));
// The restorable purge's videos side (Platform settings → Retention): admin-api's run starts it and waits for the job.
// A second start while one is queued or running returns that one (existing: true).
app.post('/retention/purge', async (c) => {
	// The purge run's id (admin-api) names the job, so a repeated start for one run is one job
	const body = (await c.req.json().catch(() => ({}))) as { runId?: unknown };
	const runId = isRetentionPurgeRunId(body.runId) ? body.runId : undefined;
	const { job, existing } = await admin.startRetentionPurge(c.env as never, actor(c), runId);
	return c.json({ success: true, result: { job, existing } }, 202);
});

// Profile emails (lib/admin/profile-emails.ts): a check or repair job, and its private report
app.get('/profile-emails/jobs', async (c) => ok(c, { items: await listProfileEmailJobs(c.env as never) }));
app.post('/profile-emails/jobs', async (c) => {
	const input = parse(z.object({ mode: z.enum(['check', 'repair']), checkJobId: z.string().min(8).max(64).optional() }).strict(), await body(c));
	return ok(c, await startProfileEmails(c.env as never, input as { mode: 'check' | 'repair'; checkJobId?: string }, actor(c)));
});
app.get('/profile-emails/jobs/:id/report', async (c) => ok(c, await profileEmailsReport(c.env as never, c.req.param('id'), Number(c.req.query('page') ?? 0))));

// Restore legacy profile fields (lib/admin/legacy-restore.ts): dry run, then a queued job
const LegacyRestoreRequest = z.object({
	/** admin-api's id for this run, also in its audit rows */
	runId: z.guid().optional(),
	approved: z
		.array(z.object({ id: z.string().regex(/^usr_[0-9a-f]{32}$/), legacyId: z.string().regex(/^[0-9a-f]{32}$/), fields: z.array(z.string().max(100)).min(1).max(50) }))
		.min(1)
		.max(300),
});
app.get('/legacy-profiles/plan', async (c) => ok(c, await admin.legacyRestorePlan(c.env)));
app.post('/legacy-profiles/restore', async (c) => {
	const request = parse(LegacyRestoreRequest, await body(c));
	return ok(c, await admin.startLegacyRestore(c.env, request.approved as never, actor(c), request.runId));
});

// Creator tiers (lib/creatorTiers.ts): who may upload and create channels.
// admin-api checks creators:manage and writes the audit row.
const CreatorQuery = z.object({
	q: z.string().max(200).optional(),
	filter: z.enum(ADMIN_CREATOR_FILTERS).optional(),
	tierId: z.string().max(40).optional(),
	cursor: z.string().max(400).optional(),
	...page,
});
const TierAssign = z
	.object({ tierId: z.string().min(1).max(40).nullable(), source: z.enum(['admin', 'subscription']).optional(), quiet: z.boolean().optional() })
	.strict();
/** Who held no row held the default (Member): the "from" of a tier change */
const heldTier = (assignment: { tierId: string } | null | undefined) => assignment?.tierId ?? DEFAULT_TIER_ID;
const TierBody = z
	.object({
		id: z.string().max(40).optional(),
		name: z.string().max(60).optional(),
		unlimited: z.boolean().optional(),
		perHour: z.coerce.number().optional(),
		perDay: z.coerce.number().optional(),
		maxConcurrent: z.coerce.number().optional(),
		maxChannels: z.coerce.number().nullable().optional(),
		captionMinutesMonth: z.coerce.number().optional(),
		importCountsAgainstLimits: z.boolean().optional(),
		audioTracksPerVideo: z.coerce.number().optional(),
		recitationMetadata: z.boolean().optional(),
		notesMax: z.coerce.number().nullable().optional(),
		// Creator support (MEM-D5 tier capability): owners on this tier may receive support
		supportReceive: z.boolean().optional(),
		// Agent access (AUN-AGENTS §6.4): empty limits use AGENT_DEFAULT_LIMITS
		agentAccess: z.boolean().optional(),
		// Channel design (AUN-CHANNEL-DESIGN CD-D1)
		channelDesign: z.boolean().optional(),
		// Shorts from videos and suggested Shorts (AUN-SHORTS-EXTRACT §9, AUN-SHORTS-SUGGEST §10): monthly allowances
		shortsExtractPerMonth: z.coerce.number().optional(),
		shortsSuggestHoursPerMonth: z.coerce.number().optional(),
		shortsSuggestAutoHoursPerMonth: z.coerce.number().optional(),
		// Upload shape (#1429): null = no limit for size and length
		maxFileMb: z.coerce.number().nullable().optional(),
		maxDurationMinutes: z.coerce.number().nullable().optional(),
		maxBatchFiles: z.coerce.number().optional(),
		agentRequestsPerMinute: z.coerce.number().nullable().optional(),
		agentWritesPerDay: z.coerce.number().nullable().optional(),
		live: z.boolean().optional(),
		liveHoursMonth: z.coerce.number().optional(),
		liveMaxConcurrent: z.coerce.number().optional(),
		liveMaxStreamMinutes: z.coerce.number().optional(),
		liveChat: z.boolean().nullable().optional(),
		livePremieres: z.boolean().nullable().optional(),
		liveEvents: z.boolean().nullable().optional(),
		uploads: z.boolean().optional(),
		channels: z.boolean().optional(),
		pages: z.boolean().optional(),
		requestable: z.boolean().optional(),
		hidden: z.boolean().optional(),
		sortOrder: z.coerce.number().optional(),
		nameAr: z.string().max(60).nullable().optional(),
		description: z.string().max(200).nullable().optional(),
		descriptionAr: z.string().max(200).nullable().optional(),
	})
	.strict();
const searchDb = (c: Context<Env>) => c.env.SEARCH_DB as D1Database;
app.get('/creators', async (c) => ok(c, await listCreators(c.env as never, parse(CreatorQuery, c.req.query()))));
app.get('/creator-tiers', async (c) => {
	// ?counts=0: the definitions only. The counts scan every profile and every assignment
	// (on QA 2026-11-11: ~38k + 11k rows per call, 1,700 calls in 17 min from the admin user
	// page's tier control, the top reader of the search database while it was overloaded),
	// and only the Creators overview and Tiers pages show them.
	if (c.req.query('counts') === '0') {
		const [items, defaultTierId] = await Promise.all([readTiers(searchDb(c)), readDefaultTierId(searchDb(c))]);
		return ok(c, { items, defaultTierId });
	}
	const [items, defaultTierId, counts, limitHits7d] = await Promise.all([
		readTiers(searchDb(c)),
		readDefaultTierId(searchDb(c)),
		tierCounts(searchDb(c)),
		limitHitsSince(searchDb(c)),
	]);
	return ok(c, { items, defaultTierId, counts, limitHits7d });
});
// Rank: the whole list in its new order, lowest first (admin-api audits it, with Undo)
const TierOrder = z.object({ ids: z.array(z.string().min(1).max(40)).min(1).max(200) }).strict();
app.put('/creator-tiers/order', async (c) => ok(c, await reorderTiers(searchDb(c), parse(TierOrder, await body(c)).ids, actor(c))));
// The default tier: what new sign-ups get (a tier id). admin-api audits it.
const TierDefault = z.object({ tierId: z.string().min(1).max(40) }).strict();
app.put('/creator-tiers/default', async (c) => ok(c, await setDefaultTier(searchDb(c), parse(TierDefault, await body(c)).tierId, actor(c))));
const TierBulk = z
	.object({
		userIds: z.array(z.string().min(1).max(128)).min(1).max(MAX_BULK_CREATOR_TIER),
		tierId: z.string().min(1).max(40).nullable(),
		dryRun: z.boolean().optional(),
	})
	.strict();
app.post('/creators/tier', async (c) => {
	const input = parse(TierBulk, await body(c)) as { userIds: string[]; tierId: string | null; dryRun?: boolean };
	const result = await bulkAssignTier(searchDb(c), input, actor(c));
	if (!input.dryRun) {
		for (const { userId, previous } of result.changed) {
			await recordTierChange(c.env as never, { userId, from: heldTier(previous), to: input.tierId ?? DEFAULT_TIER_ID, reason: 'admin' });
		}
	}
	return ok(c, result);
});
app.post('/creator-tiers', async (c) => {
	// Admins never type ids: any id sent is ignored and one is made from the name (lib/creatorTiers newTierId)
	const { id: _ignored, ...input } = parse(TierBody, await body(c));
	return ok(c, await createTier(searchDb(c), input, actor(c), undefined, { requireLocalized: true }));
});
app.put('/creator-tiers/:id', async (c) => ok(c, await saveTier(searchDb(c), c.req.param('id'), parse(TierBody, await body(c)), actor(c), { requireLocalized: true })));
// Soft delete (restorable for 30 days); the admin-api cleanup purges through POST /creator-tiers/purge
const TierDelete = z.object({ reason: z.string().max(500).nullable().optional() }).strict();
app.delete('/creator-tiers/:id', async (c) => {
	const input = parse(TierDelete, (await c.req.json().catch(() => null)) ?? {});
	return ok(c, await deleteTier(searchDb(c), c.req.param('id'), { actorId: actor(c), reason: input.reason?.trim() || null }));
});
app.get('/creator-tiers/deleted', async (c) => ok(c, { items: await readDeletedTiers(searchDb(c)) }));
app.post('/creator-tiers/:id/restore', async (c) => ok(c, await restoreTier(searchDb(c), c.req.param('id'))));
app.post('/creator-tiers/:id/purge-request', async (c) => ok(c, await requestTierPurge(searchDb(c), c.req.param('id'), actor(c))));
// `ranges`: the deleted_at ranges due (each tier past the window it was deleted under, shared-types dueRanges);
// `cutoff`: what every server understands (at or before it), used when no ranges are sent
const TierPurge = z
	.object({
		cutoff: z.string().datetime().nullable(),
		ranges: z.array(z.object({ from: z.string().datetime().nullable(), before: z.string().datetime() }).strict()).max(20).optional(),
		limit: z.number().int().min(1).max(500).optional(),
		keep: z.array(z.string().min(1).max(40)).max(500).optional(),
	})
	.strict();
app.post('/creator-tiers/purge', async (c) => {
	const input = parse(TierPurge, await body(c));
	const due = input.ranges ? input.ranges.map((r) => ({ from: r.from ?? null, before: r.before })) : input.cutoff ? input.cutoff : [];
	return ok(c, await purgeTiers(searchDb(c), due, input.limit, input.keep ?? []));
});
app.get('/users/:id/creator-tier', async (c) => ok(c, { assignment: await readAssignment(searchDb(c), c.req.param('id')) }));
// Agent access per user (AUN-AGENTS §6.4): an admin's allow or deny that beats the tier.
// admin-api checks creators:manage and writes the audit row (with the previous value, for Undo).
const AgentOverrideBody = z.object({ override: z.enum(['allow', 'deny']).nullable(), reason: z.string().max(500).nullable().optional() }).strict();
app.get('/users/:id/agent-access', async (c) => {
	const userId = c.req.param('id');
	const [override, access] = await Promise.all([readAgentOverride(searchDb(c), userId), resolveAgentCallerAccess(searchDb(c), userId, null)]);
	return ok(c, { override, access });
});
app.put('/users/:id/agent-access', async (c) => {
	const input = parse(AgentOverrideBody, await body(c));
	return ok(c, await setAgentOverride(searchDb(c), c.req.param('id'), input.override, actor(c), input.reason ?? null));
});
// Operations -> Agents: requests per app over the last days (lib/agents/usage.ts)
const AgentUsageQuery = z.object({ days: z.coerce.number().int().min(1).max(30).optional() });
app.get('/agents/usage', async (c) => ok(c, await agentUsageByClient(searchDb(c), parse(AgentUsageQuery, c.req.query()).days ?? 7)));
// Operations -> Troubleshooting: URL pulls (feature job video_pull_ingest, lib/agents/pull.ts); never the link
const PullJobsQuery = z.object({
	status: z.enum(['queued', 'pulling', 'done', 'failed']).optional(),
	video: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
	limit: z.coerce.number().int().min(1).max(100).optional(),
});
app.get('/agents/pulls', async (c) => {
	const q = parse(PullJobsQuery, c.req.query());
	return ok(c, { items: await listPullJobs(c.env as never, { status: q.status, videoId: q.video, limit: q.limit }) });
});
app.put('/users/:id/creator-tier', async (c) => {
	const input = parse(TierAssign, await body(c));
	const result = await assignTier(searchDb(c), c.req.param('id'), input.tierId, actor(c), input.source ?? 'admin');
	// The user is told (in the app and by email), except for an invite's tier (`quiet`: the invite says it)
	await recordTierChange(c.env as never, { userId: c.req.param('id'), from: heldTier(result.previous), to: result.assignment?.tierId ?? DEFAULT_TIER_ID, reason: 'admin', quiet: input.quiet === true });
	return ok(c, result);
});

// Tier requests (lib/tierRequests.ts, wiki AUN-TIER-REQUESTS): the admin's queue and decisions.
// admin-api checks creators:manage, writes the audit row and queues the delivery job, which calls
// notify (in-app notice, deduplicated per decision) and records the email outcome through delivery.
const TierRequestQuery = z.object({
	filter: z.enum(ADMIN_TIER_REQUEST_FILTERS).optional(),
	cursor: z.string().max(400).optional(),
	pageSize: z.coerce.number().int().min(1).max(100).optional(),
});
const TierDecision = z.object({ decision: z.enum(['approve', 'decline']), reason: z.string().max(2000).nullable().optional() }).strict();
const TierDelivery = z
	.object({ notified: z.boolean().optional(), emailStatus: z.enum(['queued', 'sent', 'sunk', 'disabled', 'no_address', 'failed']).optional(), emailError: z.string().max(500).nullable().optional() })
	.strict();
const tierRequestsEnv = (c: Context<Env>) => c.env as unknown as TierRequestsEnv;
// "Allow tier requests" (owner rule 2026-11-15, shared-types UPGRADE_MODES): with no payment provider
// enabled it decides between the request form and "Upgrades aren't available"; admin-api audits it
app.get('/tier-requests/settings', async (c) => ok(c, { ...(await readRequestsAllowed(searchDb(c), { fresh: true })), ...(await upgradeMode(c.env as never)) }));
const RequestsSetting = z.object({ allowed: z.boolean() }).strict();
app.put('/tier-requests/settings', async (c) => {
	const result = await setRequestsAllowed(searchDb(c), parse(RequestsSetting, await body(c)).allowed, actor(c));
	return ok(c, { ...result, ...(await upgradeMode(c.env as never)) });
});
app.get('/tier-requests', async (c) => ok(c, await listTierRequests(tierRequestsEnv(c), parse(TierRequestQuery, c.req.query()) as never)));
app.get('/tier-requests/:id', async (c) => ok(c, { request: await readTierRequestForAdmin(tierRequestsEnv(c), c.req.param('id')) }));
app.post('/tier-requests/:id/decide', async (c) => {
	const input = parse(TierDecision, await body(c));
	const result = await decideTierRequest(searchDb(c), c.req.param('id'), { approve: input.decision === 'approve', reason: input.reason ?? null, actorId: actor(c) });
	// Stored as a change; the decision's own delivery tells the user (no second notice)
	if (result.request.status === 'approved') {
		await recordTierChange(c.env as never, { userId: result.request.userId, from: result.request.fromTierId, to: result.request.tierId, reason: 'request', requestId: result.request.id, quiet: true });
	}
	return ok(c, result);
});
// Channel move emails (lib/channelMoveMail.ts): what one says now, read by the email job
app.get('/channel-move-mails/:event/:id', async (c) => ok(c, await readMoveMail(c.env as never, c.req.param('event'), c.req.param('id'))));
// Channel team email invitations (lib/channelInviteMail.ts)
app.get('/channel-invite-mails/:id', async (c) => ok(c, await readInviteMail(c.env as never, c.req.param('id'))));
const MoveMailDelivery = z.object({ status: z.enum(['sent', 'sunk', 'disabled', 'no_address', 'failed']) }).strict();
app.post('/channel-move-mails/:event/:id/delivery', async (c) => {
	const { status } = parse(MoveMailDelivery, await body(c));
	await recordMoveMail(c.env as never, c.req.param('event'), c.req.param('id'), status);
	return ok(c, { recorded: true });
});

// Tier changes (lib/tierChanges.ts): the email job reads one and records what it did
app.get('/tier-changes/:id', async (c) => {
	const change = await readTierChange(searchDb(c), c.req.param('id'));
	if (!change) throw new CreatorTierError(404, 'tier_change_not_found');
	return ok(c, { change });
});
const TierChangeDelivery = z.object({ emailStatus: z.string().min(1).max(20), emailError: z.string().max(500).nullable().optional() }).strict();
app.post('/tier-changes/:id/delivery', async (c) => {
	const input = parse(TierChangeDelivery, await body(c));
	await recordTierChangeEmail(searchDb(c), c.req.param('id'), input.emailStatus, input.emailError ?? null);
	return ok(c, { recorded: true });
});
app.post('/tier-requests/:id/notify', async (c) => {
	const db = searchDb(c);
	const row = await readRequestRow(db, c.req.param('id'));
	if (!row) throw new TierRequestError(404, 'tier_request_not_found');
	if (row.status !== 'approved' && row.status !== 'declined') throw new TierRequestError(409, 'tier_request_not_decided');
	const payload = decisionNotificationPayload(
		{ id: row.id, userId: row.user_id, status: row.status, decidedAt: row.decided_at, tierName: row.tier_name },
		await readTier(db, row.tier_id),
	);
	if (!(await enqueueNotification(c.env as unknown as NotificationsEnv, payload))) throw new TierRequestError(503, 'notification_not_queued', 'The notification could not be queued');
	await recordDelivery(db, row.id, { notified: true });
	return ok(c, { queued: true, decidedAt: row.decided_at });
});
app.post('/tier-requests/:id/delivery', async (c) => {
	const input = parse(TierDelivery, await body(c));
	await recordDelivery(searchDb(c), c.req.param('id'), input);
	return ok(c, { recorded: true });
});

// Caption minutes (AUN-CAPTIONS §6): the user's month and the admin's grants; admin-api audits each change
app.get('/users/:id/caption-minutes', async (c) => {
	const db = searchDb(c);
	const userId = c.req.param('id');
	const usage = await readUsage(db, await subjectOfUser(db, userId));
	const [grants, ledger] = await Promise.all([listGrants(db, userId), listLedger(db, userId)]);
	return ok(c, { usage, grants, ledger });
});
const GrantBody = z.object({ minutes: z.coerce.number(), scope: z.enum(['month', 'until_used']), reason: z.string().max(500) }).strict();
app.post('/users/:id/caption-minutes/grants', async (c) => ok(c, { grant: await addGrant(searchDb(c), c.req.param('id'), parse(GrantBody, await body(c)), actor(c)) }));
const GrantRevoke = z.object({ reason: z.string().max(500) }).strict();
app.post('/users/:id/caption-minutes/grants/:grantId/revoke', async (c) =>
	ok(c, { grant: await revokeGrant(searchDb(c), c.req.param('id'), c.req.param('grantId'), parse(GrantRevoke, await body(c)).reason, actor(c)) }),
);

// Captions & translation settings (AUN-CAPTIONS §10, O2, O4, O5, O6, O7); admin-api audits each change
// DeepL: the key a super admin set on Caption settings (sealed, SEARCH_DB), else a bound AI_KEY_DEEPL secret
const deeplState = async (c: Context<Env>) => {
	const source = await deeplKeySource(c.env as never);
	return { deeplKeyBound: source !== null, deeplKeySource: source };
};
// Mobile apps → Play Integrity: whether the older PLAY_INTEGRITY_SERVICE_ACCOUNT worker secret is bound
// (only that it is; never any of it). admin-api shows it as the key in use when none is set on the page
app.get('/attestation/play-integrity-key', async (c) => {
	const v = (c.env as { PLAY_INTEGRITY_SERVICE_ACCOUNT?: string | { get(): Promise<string> } }).PLAY_INTEGRITY_SERVICE_ACCOUNT;
	const bound = !!v && !!(typeof v === 'string' ? v.trim() : (await v.get().catch(() => '')).trim());
	return ok(c, { bound });
});
// Features page (FEAT-4, wiki AUN-FEATURES §5.3): old settings and set-up state; admin-api owns the switches
app.get('/features/state', async (c) => ok(c, await featureSwitchState(c.env as never)));

app.get('/captions/settings', async (c) => {
	const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
	const [{ settings, sources }, editions, translations, waiting] = await Promise.all([
		readCaptionSettingsWithSources(c.env as never),
		platformEditions(searchDb(c)),
		searchDb(c).prepare('SELECT kind, COUNT(*) AS requests, SUM(items) AS items, SUM(cached) AS cached FROM translation_audit WHERE at >= ? GROUP BY kind').bind(since).all<{ kind: string; requests: number; items: number; cached: number }>(),
		// Jobs waiting for the budget, and failed ones (the page links both to Operations › Captions jobs, where Retry is)
		searchDb(c)
			.prepare(
				`SELECT SUM(status = 'waiting_budget') AS n, SUM(status = 'waiting_budget' AND kind = 'translate') AS translate,
				 MIN(CASE WHEN status = 'waiting_budget' THEN updated_at END) AS oldest, SUM(status = 'failed') AS failed
				 FROM caption_jobs WHERE status IN ('waiting_budget', 'failed')`,
			)
			.first<{ n: number | null; translate: number | null; oldest: string | null; failed: number | null }>(),
	]);
	const deepl = await deeplState(c);
	return ok(c, {
		settings,
		sources,
		...deepl,
		// Values the admin cannot change here: read from the environment or fixed in code (the page says which)
		environment: { deeplKey: deepl.deeplKeyBound ? 'bound' : 'missing', environment: (c.env as { ENVIRONMENT?: string }).ENVIRONMENT ?? 'development' },
		waitingBudget: { total: Number(waiting?.n ?? 0), translate: Number(waiting?.translate ?? 0), oldest: waiting?.oldest ?? null },
		failedJobs: { total: Number(waiting?.failed ?? 0) },
		// The code defaults for this environment, so the page can say "Default ($100 a month), not set"
		defaults: defaultCaptionSettings(c.env as { ENVIRONMENT?: string }),
		editions,
		translations30d: translations.results ?? [],
	});
});
app.put('/captions/settings', async (c) => {
	let saved;
	try {
		// A larger budget wakes the jobs waiting for it (processor captions/budget-resume.ts)
		saved = await saveCaptionSettingsAndResume(c.env as never, await body(c), actor(c), executionCtxOf(c));
	} catch (error) {
		// The page shows why next to the field
		if (error instanceof CaptionJobHttpError && error.status === 400) {
			return apiError(c, 400, error.code, { fields: { [String(error.extra.field)]: String(error.extra.reason) } });
		}
		throw error;
	}
	forgetFeatureSettings();
	return ok(c, { settings: saved.settings, ...(saved.resume ? { resume: saved.resume } : {}), ...(await deeplState(c)) });
});
// A settings save's wake of the waiting jobs: how many it started, how many still wait (the save notice)
app.get('/captions/settings/resume/:id', async (c) => {
	const id = parse(z.object({ id: z.guid() }), { id: c.req.param('id') }).id;
	const run = await captionBudgetResumeRun(c.env as never, id);
	if (!run) return apiError(c, 404, 'not_found');
	return ok(c, run);
});
// Captions jobs view (videos admin): transcription and translation jobs by state; admin-api checks
// creators:manage for the actions and audits each one
const CaptionJobsQuery = z.object({
	filter: z.enum(ADMIN_CAPTION_JOB_FILTERS).default('active'),
	limit: z.coerce.number().int().min(1).max(ADMIN_CAPTION_JOBS_PAGE_MAX).default(50),
	cursor: z.string().max(400).optional(),
});
const CaptionJobId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
app.get('/captions/jobs', async (c) => ok(c, await listAdminCaptionJobs(c.env as never, parse(CaptionJobsQuery, c.req.query()))));
app.post('/captions/jobs/cancel-duplicates', async (c) => ok(c, await cancelDuplicateCaptionJobs(c.env as never)));
app.post('/captions/jobs/:jobId/cancel', async (c) => {
	const job = await adminCancelCaptionJob(c.env as never, parse(CaptionJobId, c.req.param('jobId')));
	return ok(c, { job });
});
app.post('/captions/jobs/:jobId/retry', async (c) => {
	const videos = new R2Repository<VideoObject>(c.env.videos as R2Bucket);
	const job = await adminRetryCaptionJob(c.env as never, parse(CaptionJobId, c.req.param('jobId')), (id) => videos.getObject(id));
	return ok(c, { job });
});
// Shorts jobs (videos admin › Operations › Shorts jobs): suggestion runs and Short exports over a range,
// the range's numbers, a job's detail and full log; admin-api checks creators:manage for Retry and
// Cancel and audits each one
const ShortsRange = z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });
const shortsRange = (c: Context<Env>) => {
	const range = parseShortsJobRange(c.req.query('from'), c.req.query('to'));
	if (!range) throw new admin.AdminError(400, 'invalid_range', `from/to: UTC days, at most ${ADMIN_SHORTS_JOB_MAX_RANGE_DAYS} days`);
	return range;
};
const ShortsList = z.object({
	kind: z.enum(ADMIN_SHORTS_JOB_KINDS),
	state: z.enum(ADMIN_SHORTS_JOB_STATES).default('all'),
	channel: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
	limit: z.coerce.number().int().min(1).max(ADMIN_SHORTS_JOBS_PAGE_MAX).default(50),
	cursor: z.string().max(400).optional(),
});
const ShortsJobId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const shortsKind = (c: Context<Env>) => parse(z.enum(['runs', 'extracts']), c.req.param('kind')) === 'runs' ? ('suggest' as const) : ('extract' as const);
app.get('/shorts/summary', async (c) => {
	parse(ShortsRange, c.req.query());
	return ok(c, await shortsJobsSummary(c.env as unknown as ShortsAdminEnv, shortsRange(c)));
});
app.get('/shorts/jobs', async (c) => {
	const q = parse(ShortsList, c.req.query());
	return ok(c, await listShortsJobs(c.env as unknown as ShortsAdminEnv, { kind: q.kind, state: q.state, range: shortsRange(c), channelId: q.channel, limit: q.limit, cursor: q.cursor }));
});
app.get('/shorts/:kind/:id', async (c) => ok(c, await shortsJobDetail(c.env as unknown as ShortsAdminEnv, shortsKind(c), parse(ShortsJobId, c.req.param('id')))));
app.get('/shorts/:kind/:id/log', async (c) => ok(c, await shortsJobFullLog(c.env as unknown as ShortsAdminEnv, shortsKind(c), parse(ShortsJobId, c.req.param('id')))));
app.post('/shorts/:kind/:id/retry', async (c) => {
	const id = parse(ShortsJobId, c.req.param('id'));
	const env = c.env as unknown as ShortsAdminEnv;
	if (shortsKind(c) === 'suggest') {
		const videos = new R2Repository<VideoObject>(c.env.videos as R2Bucket);
		const out = await adminRetryShortSuggestionRun(env as never, id, (videoId) => videos.getObject(videoId), actor(c));
		return ok(c, { state: out.state, job: toAdminRun(out.run, {}) });
	}
	const out = await adminRetryShortExtraction(env, id, actor(c));
	return ok(c, { state: out.state, job: toAdminExtract(out.row, {}) });
});
app.post('/shorts/:kind/:id/cancel', async (c) => {
	const id = parse(ShortsJobId, c.req.param('id'));
	const env = c.env as unknown as ShortsAdminEnv;
	if (shortsKind(c) === 'suggest') return ok(c, { job: toAdminRun(await adminCancelShortSuggestionRun(env as never, id, actor(c)), {}) });
	return ok(c, { job: toAdminExtract(await adminCancelShortExtraction(env, id, actor(c)), {}) });
});
app.get('/captions/quran-translations/editions', async (c) => {
	const lang = (c.req.query('language') ?? '').toLowerCase();
	if (!/^[a-z]{2,3}$/.test(lang)) throw new admin.AdminError(400, 'invalid_language', 'a language code is required');
	const editions = await listTranslationEditions(c.env as never, lang);
	if (!editions) throw new admin.AdminError(409, 'quran_unavailable', 'Quran Foundation cannot be reached');
	return ok(c, { editions });
});
const EditionBody = z.object({ id: z.coerce.number().int().positive() }).strict();
app.put('/captions/quran-translations/:lang', async (c) => {
	const lang = c.req.param('lang').toLowerCase();
	if (!/^[a-z]{2,3}$/.test(lang) || lang === 'ar') throw new admin.AdminError(400, 'invalid_language', 'a language code other than ar');
	const { id } = parse(EditionBody, await body(c));
	const editions = await listTranslationEditions(c.env as never, lang);
	if (!editions) throw new admin.AdminError(409, 'quran_unavailable', 'Quran Foundation cannot be reached; nothing changed');
	const edition = editions.find((e) => e.id === id);
	if (!edition) throw new admin.AdminError(400, 'unknown_edition', `no ${lang} edition ${id}`);
	await searchDb(c)
		.prepare(
			`INSERT INTO quran_translation_defaults (lang, qf_translation_id, name, updated_by, updated_at) VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT (lang) DO UPDATE SET qf_translation_id = excluded.qf_translation_id, name = excluded.name, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
		)
		.bind(lang, edition.id, edition.name.slice(0, 200), actor(c), new Date().toISOString())
		.run();
	await invalidateQuranCreditsCache();
	return ok(c, { editions: await platformEditions(searchDb(c)) });
});
app.delete('/captions/quran-translations/:lang', async (c) => {
	await searchDb(c).prepare('DELETE FROM quran_translation_defaults WHERE lang = ?').bind(c.req.param('lang').toLowerCase()).run();
	await invalidateQuranCreditsCache();
	return ok(c, { editions: await platformEditions(searchDb(c)) });
});

// Admin jobs (heavy actions run from the admin-jobs queue; see lib/admin/jobs.ts)
const JobQuery = z.object({
	status: z.enum(ADMIN_JOB_STATUSES).optional(),
	kind: z.enum(ADMIN_JOB_KINDS).optional(),
	targetKind: z.enum(['channel', 'video', 'user']).optional(),
	targetId: z.string().max(200).optional(),
	limit: z.coerce.number().int().min(1).max(100).optional(),
	/** The next page (the previous page's nextCursor) */
	cursor: z.string().max(200).optional(),
	/** admins: without the jobs only super admins see (admin-api asks so for anyone else) */
	shown: z.enum(['all', 'admins']).optional(),
});
app.get('/jobs', async (c) => ok(c, await listJobsPage(c.env, parse(JobQuery, c.req.query()))));
app.get('/jobs/counts', async (c) => {
	const shown = c.req.query('shown') === 'admins' ? 'admins' : 'all';
	return ok(c, { failed: await countJobs(c.env, 'failed', shown), retrying: await countJobs(c.env, 'retrying', shown) });
});
// "Retry all failed" (lib/admin/retryFailed.ts). admin-api names the kinds this admin may retry; the filters are the Jobs page's
const RetryFailedQuery = z.object({
	kinds: z.string().max(4000).transform((v) => v.split(',').filter(Boolean)).pipe(z.array(z.enum(ADMIN_JOB_KINDS)).max(ADMIN_JOB_KINDS.length)),
	kind: z.enum(ADMIN_JOB_KINDS).optional(),
	targetKind: z.enum(['channel', 'video', 'user', 'billing', 'support', 'duplicates']).optional(),
	targetId: z.string().max(200).optional(),
});
const RetryFailedBody = RetryFailedQuery.extend({
	kinds: z.array(z.enum(ADMIN_JOB_KINDS)).max(ADMIN_JOB_KINDS.length),
	/** The dialog's id for this request: the same one again finds the run it already started */
	requestId: z.string().regex(/^[A-Za-z0-9-]{8,64}$/),
});
app.get('/jobs/retry-failed/count', async (c) => {
	const q = parse(RetryFailedQuery, c.req.query());
	return ok(c, { count: await countRetryableFailed(c.env, { ...q, kinds: q.kinds ?? [] }) });
});
app.post('/jobs/retry-failed', async (c) => {
	const input = parse(RetryFailedBody, await c.req.json().catch(() => ({})));
	return ok(c, await startRetryFailed(c.env, { ...input, kinds: input.kinds ?? [], requestId: input.requestId, actorId: actor(c) }));
});
app.get('/jobs/retry-failed/:id', async (c) => {
	const progress = await retryFailedProgress(c.env, c.req.param('id'));
	if (!progress) throw new admin.AdminError(404, 'job_not_found');
	return ok(c, progress);
});
// The watchdog for stalled jobs (lib/admin/jobs.ts sweepStalledJobs): its last run, and Run now (it also runs every 10 minutes)
app.get('/jobs/watchdog', async (c) => ok(c, { last: await lastWatchdogRun(c.env) }));
app.post('/jobs/watchdog', async (c) => {
	const env = c.env as never;
	return ok(c, { last: await sweepStalledJobs(env, { by: actor(c), onFailed: adminJobFailed(env) }) });
});
// The job with its log (what happened, oldest first)
app.get('/jobs/:id', async (c) => {
	const job = await getJobWithLog(c.env, c.req.param('id'));
	if (!job) throw new admin.AdminError(404, 'job_not_found');
	return ok(c, job);
});
app.post('/jobs/:id/retry', async (c) => {
	const existing = await getJob(c.env, c.req.param('id'));
	if (!existing) throw new admin.AdminError(404, 'job_not_found');
	if (!canRetry(existing)) throw new admin.AdminError(409, 'job_not_failed', 'Only failed or canceled jobs can be retried');
	return ok(c, await retryJob(c.env, existing.id, { allowCancelled: true }));
});
// Stops a job that has not finished (a running step finishes first); Retry starts it again
app.post('/jobs/:id/cancel', async (c) => {
	const existing = await getJob(c.env, c.req.param('id'));
	if (!existing) throw new admin.AdminError(404, 'job_not_found');
	if (!cancellableKind(existing.kind)) throw new admin.AdminError(409, 'job_not_cancellable', 'A data erasure cannot be canceled');
	if (!canCancel(existing)) throw new admin.AdminError(409, 'job_finished', 'The job has already finished');
	// A stuck-job cancel (admin-api's retention purge) says when the job last moved: one that moved since is left
	const { ifUpdatedBefore } = parse(z.object({ ifUpdatedBefore: z.string().datetime().optional() }), await body(c));
	const job = await cancelJob(c.env, existing.id, undefined, ifUpdatedBefore ? { ifUpdatedBefore } : {});
	// Finished (or moved) between the read and the update: the conditional update left it as it was
	if (job?.status !== 'cancelled') {
		if (ifUpdatedBefore && job && canCancel(job)) throw new admin.AdminError(409, 'job_moved', 'The job moved since; it is not stuck');
		throw new admin.AdminError(409, 'job_finished', 'The job has already finished');
	}
	return ok(c, job);
});

// ---------------------------------------------------------------------------
// Live streaming providers (D3; lib/live/*). admin-api checks the permission
// and writes the audit rows. Settings apply to new streams within 15 s and
// never touch a session that is live.
// ---------------------------------------------------------------------------
const LiveOverride = z.object({ provider: z.enum(LIVE_PROVIDERS), note: z.string().max(500).nullable().optional() }).strict();
const LiveMove = z.object({ provider: z.enum(LIVE_PROVIDERS).nullable() }).strict();
const LiveCompareQuery = z.object({
	from: z.string().regex(/^\d{4}-\d{2}-\d{2}/).optional(),
	to: z.string().regex(/^\d{4}-\d{2}-\d{2}/).optional(),
	tests: z.enum(['1', '0']).optional(),
});
const LiveSessionsQuery = z.object({
	status: z.enum(['active', 'recent']).optional(),
	provider: z.enum(LIVE_PROVIDERS).optional(),
	limit: z.coerce.number().int().min(1).max(100).optional(),
	offset: z.coerce.number().int().min(0).max(1_000_000).optional(),
});
const liveEnv = (c: Context<Env>) => c.env as unknown as LiveEnv & { videos: R2Bucket };

app.get('/live/settings', async (c) => {
	const settings = await readLiveRouting(searchDb(c));
	const [usage, overrides] = await Promise.all([providerUsage(liveEnv(c), settings), listChannelOverrides(searchDb(c))]);
	return ok(c, { settings, usage, overrides });
});
app.put('/live/settings', async (c) => {
	const out = await writeLiveRouting(searchDb(c), await body(c), actor(c));
	return ok(c, out);
});
/** Reset to the shipped defaults (the settings row is removed). */
app.delete('/live/settings', async (c) => ok(c, await resetLiveRouting(searchDb(c))));
app.put('/live/overrides/:channelId', async (c) => {
	const input = parse(LiveOverride, await body(c));
	const channelId = c.req.param('channelId');
	const out = await setChannelOverride(searchDb(c), channelId, input.provider, input.note?.trim() || null, actor(c));
	return ok(c, { channelId, provider: input.provider, ...out });
});
app.delete('/live/overrides/:channelId', async (c) => {
	const channelId = c.req.param('channelId');
	return ok(c, { channelId, ...(await removeChannelOverride(searchDb(c), channelId)) });
});
/** A moderator's decision about a live stream or a chat message (lib/admin/liveModeration.ts). */
const LiveModeration = z.object({ entityType: z.enum(['livestream', 'live_chat']), entityId: z.string().min(1).max(200), action: z.enum(['removed', 'warning', 'banned', 'deleted', 'restored']), notes: z.string().max(2000).nullish() });
app.post('/live-moderation', async (c) => {
	const input = parse(LiveModeration, await body(c));
	return ok(c, await moderateLive(liveEnv(c), { ...input, actorId: actor(c) }));
});
/** Hides a comment, or with `hidden: false` shows one that moderation hid again (lib/admin/commentModeration.ts). */
const CommentModeration = z.object({ on: z.enum(['video', 'post']), parentId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/), commentId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/), hidden: z.boolean().default(true) }).strict();
app.post('/comment-moderation', async (c) => {
	const { hidden, ...input } = parse(CommentModeration, await body(c));
	const executionCtx = waitUntilOf(c);
	return ok(c, await (hidden ? holdComment : releaseComment)(c.env as never, { ...input, actorId: actor(c) }, executionCtx && { waitUntil: executionCtx }));
});
/** The stream's next session goes to `provider` (null cancels). A live session is never moved. */
app.post('/live/streams/:id/move', async (c) => {
	const input = parse(LiveMove, await body(c));
	const id = c.req.param('id');
	let previous: string | null = null;
	const updated = await new NonVideoRepository<LiveStreamRecord>(liveEnv(c).videos).updateObject(`livestream:${id}`, (fresh) => {
		previous = fresh.providerMove ?? null;
		fresh.providerMove = input.provider;
	});
	if (!updated) throw new admin.AdminError(404, 'not_found', 'Live stream not found');
	return ok(c, { id, providerMove: input.provider, previous, currentProvider: updated.provider ?? null });
});
app.get('/live/sessions', async (c) => {
	const q = parse(LiveSessionsQuery, c.req.query());
	const where: string[] = [];
	const binds: unknown[] = [];
	if (q.status === 'active') where.push("s.status IN ('provisioned', 'live')");
	if (q.provider) {
		where.push('s.provider = ?');
		binds.push(q.provider);
	}
	const { results } = await searchDb(c)
		.prepare(
			`SELECT s.*, ch.admin_title AS channel_name FROM live_sessions s
			   LEFT JOIN content_ownership ch ON ch.kind = 'channel' AND ch.id = s.channel_id
			  ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY s.created_at DESC LIMIT ? OFFSET ?`,
		)
		.bind(...binds, (q.limit ?? 50) + 1, q.offset ?? 0)
		.all();
	// One extra row says whether another page follows
	const rows = results ?? [];
	return ok(c, { items: rows.slice(0, q.limit ?? 50), more: rows.length > (q.limit ?? 50) });
});
app.get('/live/compare', async (c) => {
	const q = parse(LiveCompareQuery, c.req.query());
	const now = Date.now();
	const to = q.to ? Date.parse(q.to) + 86_400_000 : now;
	const from = q.from ? Date.parse(q.from) : to - 30 * 86_400_000;
	const settings = await readLiveRouting(searchDb(c));
	return ok(c, await compareProviders(searchDb(c), settings, from, to, { includeTests: q.tests === '1', now }));
});
/** End a session (admin). Used for stuck sessions; the owner normally ends their own. */
app.post('/live/sessions/:id/end', async (c) => {
	const session = await readSession(searchDb(c), c.req.param('id'));
	if (!session) throw new admin.AdminError(404, 'not_found', 'Session not found');
	const out = await streamEnd(liveEnv(c) as never, { ...((await readStream(liveEnv(c) as never, session.stream_id)) ?? { id: session.stream_id, title: '', userId: '', status: 'live' }), sessionId: session.id } as LiveStreamRecord, 'admin');
	return ok(c, { session: out.session });
});

provide('adminInternalRouter', app);

export default app;

async function designAnswer(c: Context<Env>, run: () => Promise<unknown>) {
	try {
		return ok(c, await run());
	} catch (error) {
		if (error instanceof ChannelDesignAdminError) return apiError(c, error.status, error.code);
		throw error;
	}
}
