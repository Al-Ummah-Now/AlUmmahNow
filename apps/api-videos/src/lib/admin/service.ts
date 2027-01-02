import { deletePostEdits, withWaitingEdit } from '../review/post-edits';
import { runRetryFailedStep } from './retryFailed';
import { runChannelDesignPublish, type DesignEnv } from '../channel-design/service';
import { CAPTION_TITLE_JOB, runBulkCaptionTitles, type BulkCaptionTitleEnv } from '../translate/bulk-caption-titles';
import { BULK_TRANSLATE_JOB, runBulkTranslate, type BulkTranslateEnv } from '../translate/bulk-translate';
import { hasOnlyPlaceholderTitles, VIDEO_TITLE_MAX, loadRetention, placeholderTitleSnapshot, RETENTION_PURGE_JOB, RETENTION_PURGE_JOB_STUCK_MS, RETENTION_PURGE_JOB_TARGET, retentionPurgeJobId, type RetentionBucket } from '@al-ummah/shared-types';
import { isAdminIndexComplete, runAdminListsStep } from './adminListIndexes';
/**
 * Admin actions on platform content, called by admin-api through
 * /internal/admin/* (admin-api checks the admin's permissions and writes the
 * audit log; this module owns the data rules).
 *
 * Every write is a conditional write on the fresh object (R2Repository), and
 * goes through the env's wrapped buckets, so the search, ownership and
 * comment indexes follow (lib/search/sync.ts).
 */
import { applyUserText, checkUserText, cleanLocalizedText, type UserTextField } from './localizedEdit';
import { disconnectChannel, eraseChannelSocial } from '../social/connect';
import { runTranscodeAction } from '../media/troubleshoot';
import { runCancelJob, runReconcileJob, runRefundJob, runSyncPricesJob, runWebhookJob } from '../billing/service';
import { stopSupportBeforeErasure } from '../support/erasure';
import { runSupportDisputeDeadlineJob, runSupportDormantJob, runSupportPayeeSyncJob, runSupportPayoutFundJob, runSupportPayoutPlanJob, runSupportPayoutSendJob, runSupportPayoutStatusJob, runSupportReconcileJob, runSupportReleaseJob, runSupportWebhookJob, vendorContext } from '../support/jobs';
import { bunnyRef } from '../media/providers';
import { adminVideoMedia } from '../media/video-override';
import { withPlayback } from '../media/playback';
import type { PlaybackSourceView } from '@al-ummah/shared-types';
import { eraseUploadTraces } from '../privacy/upload-traces';
import {
	applySuspensionHold,
	can,
	channelRoleOf,
	channelHold,
	deletedChannelHold,
	deletedUserHold,
	isHeldBy,
	LEGACY_RESTORE_TARGET,
	liftSuspensionHold,
	userHold,
	type AdminChannelDetail,
	type AdminDeletion,
	type AdminDeletionKind,
	type AdminJob,
	type AdminJobKind,
	type AdminUserDetail,
	type AdminVideoDetail,
	type SuspendableRecord,
	type SuspensionInfo,
	type VideosBan,
} from '@al-ummah/shared-types';
import R2Repository, { NonVideoRepository } from '../r2Repo';
import { logger } from '../logger';
import { isSystemPlaylist } from '../library';
import Queue, { MessageType } from '../queue';
import { postLocationKey } from '../community-posts';
import { isOwnershipComplete } from '../search/ownership';
import { claimDefaultHandle, claimHandle, dropHandleHistory, handleHistoryKey, handleKey, normalizeHandleInput, OFFICIAL_HANDLES, readHandleEntry, releaseHandle, releaseReplacedHandle } from '../channelHandles';
import { pickNewMainChannel, removeChannelPostsAndSections, softDeleteChannelObjectsStep, type OwnedChannelSummary } from '../channelDeletion';
import { findStoredComment, removeStoredComment, type StoredComment } from '../comments';
import { eraseUserSubscriptions, subscriberCounts, subscribedChannelIds } from '../subscription-store';
import { eraseUserData } from '../privacy/user-data';
import { CLEANUP, PartTaken, endParts, erasedRecord, takePart, unlessUnderCase, type EraseTarget } from '../privacy/erase-targets';
import { hasRunAccounts, isRunAccount } from '../e2e/runAccounts';
import { eraseMediaHooks, runEraseMedia } from '../privacy/erase-media';
import { flagResumeUnavailable, flagUnreadableChannel } from '../privacy/notices';
import { OperationBudget } from '../privacy/scan';
import { RUN_USER_SWEEP_ACTOR, eraseRunUserData } from '../privacy/run-user-erase';
import { BunnyStreamClient } from '../bunny/stream';
import { bunnyClientForVideo, type LibraryHints } from '../bunny/libraries';
import { removeCollectionsFor, renameCollectionsForChannel, renameCollectionsForUser, userCollectionName } from '../channelCollection';
import { purgeVideoMedia, type MediaEnv } from '../media/r2-delivery';
import { hideNotificationsOf, setNotificationsHidden } from '../notifications';
import { deleteOriginal } from '../media/originals';
import { moveOutcomeOfRow } from '../channelMoveOutcome';
import { releaseClaimFor } from '../uploads/initiateOnce';
import { refundUploadSession } from '../../middleware/upload-limits';
import { claimSessionRefund } from '../uploads/lifecycle';
import { channelPlaylistIds, countChannelPlaylists } from '../channelPlaylists';
import { dropVideoReferences, eraseCaptionJobs, eraseChannelPostImages, erasePostImages, eraseVideoImages } from './purgeCopies';
import { deleteVideoSideRecords, scheduleKey } from '../videoSideRecords';
import { cancelInvitationsOfMovedChannel, purgeChannelCollaborations } from '../collaborationsLifecycle';
import { endSession, ensureProviderStopped } from '../live/service';
import type { LiveSessionRow } from '../live/store';
import { notifyTeam, recordTeamActivity } from '../channelTeam';
import { channelParams } from '../channelName';
import { channelOwnerTier, countChannelSlots, readAssignment, removeTierOfErasedAccount } from '../creatorTiers';
import { bansFor, deleteBan, readBan, writeBan } from './bans';
import { cancelJob, createJob, getJob, listJobs, type JobHandler, type JobOutcome, type JobQueue } from './jobs';
import { reindexPostComments } from '../channelComments/jobs';
import { lastDeletionCleanup, pendingDeletion, purgeDeletionNow, recordDeletion, removeDeletion, requestPurge, runDeletionCleanup, withDeletionLease, type PurgeOutcome } from './deletions';
import { purgeSeasons } from '../islamic-seasons';
import { forgetPendingUserDeletion } from './pendingUserDeletion';
import { approvedFromPlan, planLegacyRestore, runLegacyRestore, type ApprovedRestore, type AuthUsersDb } from './legacy-restore';
import { runProfileEmails, type ProfileEmailsEnv } from './profile-emails';
import { accountEmailForDisplay, authEmail, normalizeEmail } from './authUsers';
import { queueMoveMail } from '../channelMoveMail';
import { OWNER_DELETED_HOLD } from '../videoTrashMarks';
import { runThumbnailRepairStep, type ThumbnailRepairEnv } from '../thumbnail/repair';
import { runOwnershipRebuildStep, type OwnershipRebuildEnv } from '../search/ownershipRebuild';
import { runDiscoveryRankJob, type DiscoveryEnv } from '../ranking/job';
import { runHelpSyncJob } from '../help/sync';
import { runLakeRebuildJob, type LakeRebuildEnv } from '../analytics/lake-rebuild';
import { runIndexRepairStep, type RepairJobEnv } from '../search/repairs';
import { runLivePurgeStep, type LivePurgeEnv } from '../live/metadata';
import { runBunnySendStep, type BunnySendEnv } from '../uploads/bunny-send';
import { runCaptionChangesStep } from '../captions/finish-changes';
import { runTranscriptRecoveryStep, type RecoverEnv } from '../captions/recover-transcripts';
import type { CaptionVersionsEnv } from '../captions/versions';
import { runOriginalsSweepStep, type OriginalsSweepJobEnv } from '../media/originals-sweep-job';
import { accessChangedFor } from '../websocket-notify';
import { runSearchReconcileStep, type SearchReconcileEnv } from '../search/backfill';
import { runPlaylistAddStep, type PlaylistEnv } from '../playlistBulk';
import { runImportAttach, type AttachEnv } from './importAttach';
import { runEdgeHashes, type ChannelVideosEnv } from './channelVideos';
import { runSourceSync, type SourceSyncEnv } from '../importSources/job';
import { runTakeoutJob } from '../importSources/takeout';
import {
	channelVideoStats,
	contentIds,
	countPrefix,
	ensureAdminIndex,
	hydrateChannels,
	readMany,
	toUserRow,
	type AdminEnv,
	adminR2Detail,
} from './directory';
import { settleTitleReview } from '../videoTitle';
import { resolveDisplayName, shownPostText, tierAllowsChannels, type NameFields } from '@al-ummah/shared-types';
import { markPublished, type PublishableState } from '../published';
import { runContainStep, type ContainEnv } from '../csam/contain';
import { runDownloadRevokeJob, type DownloadRevokeEnv } from '../downloads/revocations';
import { runImageIndexStep } from '../csam/imageOwners';
import { runStoredPicturesStep } from '../media/stored-pictures';
import { runProcessingRetryAllStep } from '../processing/retry';
import { loadProcessingCandidates } from '../../endpoints/video/processingInternal';
import { finalizeDuplicatePurge, readRemoval, finishDuplicateRestore, runDuplicateRemovalStep, runDuplicateRestoreStep } from '../duplicates/removal-job';
import { adminPostsPage } from './postIndex';
import { runPlaylistDuplicateRemoval } from '../duplicates/jobs';
import { runDuplicateScanStep } from '../duplicates/scan-job';
import { runPlaylistSuggestScanStep } from '../playlistSuggest/scan-job';
import { runBulkTranscribe } from '../captions/bulk-transcribe';
import { runOriginalDates } from './originalDates';

type Row = Record<string, any>;

import { DuplicateVideoBusy, withDuplicateVideoLeases, type DuplicateVideoLease } from '../duplicates/leases';
import { tellCollaborators } from '../collaborationNotices';

export interface AdminServiceEnv extends AdminEnv {
	queue?: Queue | { send(message: unknown): Promise<void> };
	channel_tabs?: R2Bucket;
	channel_sections?: R2Bucket;
	'bunny-stream-key'?: { text(): Promise<string> } | string;
	bunny_stream_library_id?: { text(): Promise<string> } | string;
	/** Legacy Bunny library of older videos (lib/bunny/libraries.ts) */
	BUNNY_LEGACY_LIBRARY_ID?: string;
	BUNNY_LEGACY_STREAM_KEY?: unknown;
	/** The admin-jobs queue (heavy actions run from it; lib/admin/jobs.ts). */
	ADMIN_JOBS_QUEUE?: JobQueue;
	/** Auth service D1, read only (account emails: lib/admin/authUsers.ts, legacy-restore.ts). */
	AUTH_DB?: AuthUsersDb;
	/** Private bucket for pre-change copies written by admin jobs. */
	ADMIN_BACKUPS?: R2Bucket;
}

export class AdminError extends Error {
	constructor(public status: 400 | 403 | 404 | 409 | 422 | 503, public code: string, message?: string) {
		super(message ?? code);
	}
}

const now = () => new Date().toISOString();
const repo = <T = Row>(bucket: R2Bucket) => new R2Repository<T>(bucket);

async function send(env: AdminServiceEnv, type: MessageType, payload: Record<string, unknown>): Promise<void> {
	try {
		await new Queue(env.queue as never).send(type, { ...payload, timestamp: now(), source: 'admin' });
	} catch (error) {
		logger.warn('[Admin] Queue send failed', { type, error: error instanceof Error ? error.message : String(error) });
	}
}

/** Stream API client for the library `video` lives in (lib/bunny/libraries.ts); null when unavailable */
async function bunny(env: AdminServiceEnv, video?: LibraryHints | null): Promise<{ client: BunnyStreamClient; libraryId: number } | null> {
	try {
		return await bunnyClientForVideo(env as never, video);
	} catch (error) {
		logger.warn('[Admin] Bunny Stream unavailable', { error: error instanceof Error ? error.message : String(error) });
		return null;
	}
}

/** Runs `task` over `items`, `limit` at a time. */
async function eachLimited<T>(items: T[], limit: number, task: (item: T) => Promise<void>): Promise<void> {
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(limit, items.length) }, async () => {
			while (next < items.length) await task(items[next++]);
		}),
	);
}

/**
 * Ids of a channel's or a user's videos (and a user's channels). The ownership
 * index answers once complete; otherwise the bucket is scanned.
 */
async function idsOf(env: AdminServiceEnv, kind: 'video' | 'channel', by: { channelId?: string; ownerId?: string }, opts: { includeDeleted?: boolean } = {}): Promise<string[]> {
	if (env.SEARCH_DB && (await ensureAdminIndex(env, kind))) return contentIds(env.SEARCH_DB, kind, by, opts);
	const bucket = kind === 'video' ? env.videos : env.channels;
	const ids: string[] = [];
	let cursor: string | undefined;
	do {
		const page = await bucket.list({ limit: 100, cursor });
		const objects = await readMany(bucket, page.objects.map((o) => o.key).filter((k) => !k.includes(':') && !k.includes('/')));
		for (const [key, value] of objects) {
			if (value.isDeleted === true && !opts.includeDeleted) continue;
			if (by.channelId ? value.channelId === by.channelId : value.userId === by.ownerId) ids.push(key);
		}
		cursor = page.truncated ? (page as { cursor?: string }).cursor : undefined;
	} while (cursor);
	return ids;
}

/**
 * Ids for a read-only view (the admin user page): always from the ownership index, even while a
 * pass is rebuilding it, as the admin lists do (#860). idsOf's fallback lists and reads every
 * object in the bucket and ensureAdminIndex runs a heal step inline; on QA's buckets that made the
 * user page take over 40 s for every user (INV-01, 2026-11-11). The lists keep the index healing,
 * and every write updates its row (withSearchSync), so a new channel shows within seconds.
 * Cascades (ban, delete, transfer) keep idsOf, which stays exact.
 */
async function indexedIdsOf(env: AdminServiceEnv, kind: 'video' | 'channel', by: { channelId?: string; ownerId?: string }): Promise<string[]> {
	if (!env.SEARCH_DB) return idsOf(env, kind, by);
	return contentIds(env.SEARCH_DB, kind, by);
}

/** Live stream records scanned per cascade (they are few; this bounds one request). */
/** A move must see every stream of the channel; this only stops a runaway scan (the job then fails loudly). */
const MOVE_STREAM_SCAN_LIMIT = 50_000;
const LIVE_STREAM_SCAN_LIMIT = 2000;

/**
 * Keys of the live streams (`livestream:<id>` in the videos bucket) of a
 * channel or owner. They are not in the ownership index, so this is a prefix
 * scan; `truncated` is true when it stopped at the limit before the end, and
 * the caller reports the cascade as incomplete so the admin retries it.
 */
async function liveStreamKeysOf(env: AdminServiceEnv, by: { channelId?: string; ownerId?: string }, limit = LIVE_STREAM_SCAN_LIMIT): Promise<{ keys: string[]; truncated: boolean }> {
	const keys: string[] = [];
	let cursor: string | undefined;
	let scanned = 0;
	do {
		const page = await env.videos.list({ prefix: 'livestream:', limit: 100, cursor });
		scanned += page.objects.length;
		const objects = await readMany(env.videos, page.objects.map((o) => o.key));
		for (const [key, value] of objects) {
			if (by.channelId ? value.channelId === by.channelId : value.userId === by.ownerId) keys.push(key);
		}
		cursor = page.truncated ? (page as { cursor?: string }).cursor : undefined;
	} while (cursor && scanned < limit);
	if (cursor) logger.warn('[Admin] Live stream scan stopped at its limit; the cascade is incomplete', { ...by, scanned });
	return { keys, truncated: !!cursor };
}

/** Holds (or lifts) on the live streams of a channel or owner; an unfinished scan counts as a failure. */
async function cascadeLiveStreams(env: AdminServiceEnv, by: { channelId?: string; ownerId?: string }, mutate: (record: Row) => boolean): Promise<{ changed: number; failed: number }> {
	const { keys, truncated } = await liveStreamKeysOf(env, by);
	const result = await cascade(env.videos, keys, mutate);
	return { changed: result.changed, failed: result.failed + (truncated ? 1 : 0) };
}

/** Applies `mutate` to each record; counts the ones that changed and the ones that failed. */
async function cascade(bucket: R2Bucket, ids: string[], mutate: (record: Row) => boolean): Promise<{ changed: number; failed: number }> {
	let changed = 0;
	let failed = 0;
	await eachLimited(ids, 8, async (id) => {
		try {
			let did = false;
			// Keys the server listed: videos and live streams alike
			await new NonVideoRepository<Row>(bucket).updateObject(id, (record) => {
				did = mutate(record);
				if (did) record.dateModified = now();
				return did;
			});
			if (did) changed++;
		} catch (error) {
			failed++;
			logger.warn('[Admin] Cascade write failed', { id, error: error instanceof Error ? error.message : String(error) });
		}
	});
	return { changed, failed };
}

/** A cascade step's outcome: done, or an error (so the job retries) when some records failed. */
function finish(result: Record<string, unknown>, failed: number): JobOutcome {
	if (failed > 0) throw new Error(`${failed} record(s) could not be updated; retrying (${JSON.stringify(result)})`);
	return { done: true, result };
}

// ---------------------------------------------------------------------------
// Channels
// ---------------------------------------------------------------------------

export async function channelDetail(env: AdminServiceEnv, id: string): Promise<AdminChannelDetail> {
	const channel = await repo(env.channels).getObject(id);
	if (!channel) throw new AdminError(404, 'channel_not_found');
	const db = env.SEARCH_DB!;
	const [stats, counts, ownerProfile, bans, playlists] = await Promise.all([
		channelVideoStats(db, id),
		subscriberCounts(env.NOTIFICATIONS_DB, [channel as never]).catch(() => new Map<string, number>()),
		channel.userId ? repo(env.profiles).getObject(channel.userId) : Promise.resolve(null),
		bansFor(db, channel.userId ? [channel.userId] : []),
		countChannelPlaylists(db, [id]),
	]);
	const [row] = await hydrateChannels(env, [
		{
			id,
			owner_id: channel.userId ?? null,
			title: channel.name,
			handle: channel.handle,
			is_verified: channel.isVerified ? 1 : 0,
			is_suspended: channel.isSuspended ? 1 : 0,
			is_public: channel.isPrivate ? 0 : 1,
			is_deleted: channel.isDeleted ? 1 : 0,
			total_views: stats.views,
			created_at: Date.parse(channel.dateCreated) || null,
		},
	]);
	const descriptionLocalized = cleanLocalizedText(channel.descriptionLocalized);
	return {
		...row,
		description: channel.description ?? '',
		verificationKind:
			channel.isVerified === true && (channel.verificationKind === 'scholar' || channel.verificationKind === 'institution') ? channel.verificationKind : null,
		...(descriptionLocalized ? { descriptionLocalized } : {}),
		coverUrl: channel.coverUrl ?? null,
		isMain: channel.isMain === true,
		suspension: (channel.suspension as SuspensionInfo | undefined) ?? null,
		stats: {
			videos: stats.videos,
			subscribers: counts.get(id) ?? 0,
			views: stats.views,
			playlists,
		},
		owner: channel.userId ? toUserRow(channel.userId, ownerProfile, bans.has(channel.userId)) : null,
	};
}

const CHANNEL_NAME: UserTextField = { plain: 'name', map: 'nameLocalized', max: 100, required: true };
const CHANNEL_DESCRIPTION: UserTextField = { plain: 'description', map: 'descriptionLocalized', max: 5000, required: false };
const VIDEO_TITLE: UserTextField = { plain: 'title', map: 'titleLocalized', max: VIDEO_TITLE_MAX, required: true };
const VIDEO_DESCRIPTION: UserTextField = { plain: 'description', map: 'descriptionLocalized', max: 10000, required: false };

export interface ChannelEdit {
	name?: string;
	nameLocalized?: Record<string, string | undefined>;
	handle?: string;
	description?: string;
	descriptionLocalized?: Record<string, string | undefined>;
	avatarUrl?: string | null;
	coverUrl?: string | null;
}

export async function updateChannel(env: AdminServiceEnv, id: string, edit: ChannelEdit, options: { officialTakeBack?: boolean } = {}): Promise<Row> {
	const channels = repo(env.channels);
	const existing = await channels.getObject(id);
	if (!existing || existing.isDeleted) throw new AdminError(404, 'channel_not_found');
	// Refused before a handle is claimed
	const texts = [
		[CHANNEL_NAME, { plain: edit.name, map: edit.nameLocalized }],
		[CHANNEL_DESCRIPTION, { plain: edit.description, map: edit.descriptionLocalized }],
	] as const;
	for (const [field, text] of texts) {
		checkUserText(field, text);
		applyUserText({ ...existing }, field, text);
	}
	let claimed: string | null = null;
	if (edit.handle !== undefined && normalizeHandleInput(edit.handle) !== (existing.handle || '')) {
		if (!env.channel_tabs) throw new AdminError(400, 'handles_unavailable');
		// An open move was started for the handle the channel has (§3.3); the take-back tool checks before it takes
		if (!options.officialTakeBack && (await openTransferJob(env, id))) throw new AdminError(409, 'transfer_in_progress');
		// Official (reserved) handles are given only by the take-back tool (super admins, a reason, the
		// holder told); a plain channel edit refuses them
		if (!options.officialTakeBack && OFFICIAL_HANDLES.has(normalizeHandleInput(edit.handle).toLowerCase())) {
			throw new AdminError(409, 'official_handle_take_back');
		}
		const claim = await claimHandle(env.channel_tabs, edit.handle, existing, { allowOfficial: options.officialTakeBack === true });
		if (claim.ok === false) throw new AdminError(409, 'handle_unavailable', claim.reason);
		claimed = claim.handle;
	}
	let previousHandle: string | undefined;
	// A write that did not land gives its claim back (a concurrent edit can make a text invalid only then)
	const giveBack = async () => {
		if (!claimed || !env.channel_tabs) return;
		await releaseReplacedHandle(env.channel_tabs, env.channels, claimed, id, false).catch((error) => {
			logger.warn('[AdminContent] Could not give back a handle claim', { channelId: id, handle: claimed, error: error instanceof Error ? error.message : String(error) });
		});
	};
	const saved = await channels
		.updateObject(id, (fresh) => {
			previousHandle = fresh.handle;
			for (const [field, text] of texts) applyUserText(fresh, field, text);
			if (edit.avatarUrl !== undefined) fresh.avatarUrl = edit.avatarUrl ?? undefined;
			if (edit.coverUrl !== undefined) fresh.coverUrl = edit.coverUrl ?? undefined;
			if (claimed) fresh.handle = claimed;
			fresh.dateModified = now();
		})
		.catch(async (error) => {
			await giveBack();
			throw error;
		});
	if (!saved) {
		await giveBack();
		throw new AdminError(404, 'channel_not_found');
	}
	if (claimed && previousHandle && env.channel_tabs && handleKey(previousHandle) !== handleKey(claimed)) {
		await releaseReplacedHandle(env.channel_tabs, env.channels, previousHandle, id);
	}
	// The channel's Bunny collections follow its name (lib/channelCollection.ts)
	if ((edit.name !== undefined || edit.nameLocalized !== undefined) && saved.name !== existing.name) await renameCollectionsForChannel(env as never, id, saved);
	await send(env, MessageType.ChannelUpdate, { channelId: id, userId: saved.userId });
	return saved;
}

/**
 * Gives a channel a default handle in place of its current one (admin handle tools, wiki
 * AUN-CHANNEL-CLAIM §4). The old handle keeps its redirect and hold like any handle change.
 * Returns the new handle.
 */
async function replaceWithDefaultHandle(env: AdminServiceEnv, channelId: string): Promise<{ channel: Row; from: string | null; to: string }> {
	if (!env.channel_tabs) throw new AdminError(400, 'handles_unavailable');
	const channel = await repo(env.channels).getObject(channelId);
	if (!channel || channel.isDeleted) throw new AdminError(404, 'channel_not_found');
	const claimed = await claimDefaultHandle(env.channel_tabs, channel as never);
	if (!claimed) throw new AdminError(409, 'handle_unavailable', 'no_default_handle');
	let previous: string | null = null;
	const saved = await repo(env.channels).updateObject(channelId, (fresh) => {
		previous = typeof fresh.handle === 'string' ? fresh.handle : null;
		fresh.handle = claimed;
		fresh.dateModified = now();
	});
	if (!saved) throw new AdminError(404, 'channel_not_found');
	if (previous && handleKey(previous) !== handleKey(claimed)) await releaseReplacedHandle(env.channel_tabs, env.channels, previous, channelId);
	await send(env, MessageType.ChannelUpdate, { channelId, userId: saved.userId });
	return { channel: saved, from: previous, to: claimed };
}

/** Release: the channel gets a default handle at once, so its page keeps a working @handle. */
export async function releaseChannelHandle(env: AdminServiceEnv, channelId: string, actorId: string): Promise<{ handle: string; previousHandle: string | null }> {
	if (await openTransferJob(env, channelId)) throw new AdminError(409, 'transfer_in_progress');
	const { channel, from, to } = await replaceWithDefaultHandle(env, channelId);
	await notifyHandleChange(env, channel, to, actorId);
	return { handle: to, previousHandle: from };
}

/**
 * Takes an official handle back from the channel that holds it (it claimed the name before the name
 * was reserved) and gives it to `channelId`. Only names on the official list; the holder gets a
 * default handle and a notice (CC-D9). A handle no channel holds is simply set.
 */
export async function takeOfficialHandle(
	env: AdminServiceEnv,
	channelId: string,
	handle: string,
	actorId: string,
): Promise<{ handle: string; previousHandle: string | null; tookFrom: string | null; holderHandle: string | null; holderPreviousHandle: string | null }> {
	if (!env.channel_tabs) throw new AdminError(400, 'handles_unavailable');
	const wanted = normalizeHandleInput(handle).toLowerCase();
	if (!OFFICIAL_HANDLES.has(wanted)) throw new AdminError(400, 'not_official_handle');
	const target = await repo(env.channels).getObject(channelId);
	if (!target || target.isDeleted) throw new AdminError(404, 'channel_not_found');
	const holder = await readHandleEntry(env.channel_tabs, wanted);
	const tookFrom = holder && holder.channelId !== channelId ? holder.channelId : null;
	for (const id of [channelId, ...(tookFrom ? [tookFrom] : [])]) {
		if (await openTransferJob(env, id)) throw new AdminError(409, 'transfer_in_progress');
	}
	const previousHandle = typeof target.handle === 'string' ? target.handle : null;
	let holderHandle: string | null = null;
	let holderPreviousHandle: string | null = null;
	if (tookFrom) {
		const replaced = await replaceWithDefaultHandle(env, tookFrom);
		holderHandle = replaced.to;
		holderPreviousHandle = replaced.from;
		await notifyHandleChange(env, replaced.channel, replaced.to, actorId);
	}
	// The name must not keep redirecting to a channel that gave it up, and a take-back overrides the
	// 14-day hold that keeps a replaced handle for its last channel
	await env.channel_tabs.delete(handleHistoryKey(wanted)).catch(() => undefined);
	const saved = await updateChannel(env, channelId, { handle: wanted }, { officialTakeBack: true });
	logger.info('[Admin] Official handle taken back', { channelId, handle: wanted, tookFrom, actorId });
	return { handle: saved.handle as string, previousHandle, tookFrom, holderHandle, holderPreviousHandle };
}

async function notifyHandleChange(env: AdminServiceEnv, channel: Row, handle: string, actorId: string): Promise<void> {
	try {
		await notifyTeam(env as never, channel.userId as string, actorId, {
			notificationKey: 'channelHandleChangedByTeam',
			params: { ...channelParams('channel', channel as never), handle },
			actionUrl: `/channels/${channel.id}`,
			entityId: channel.id as string,
			dedupeKey: `handle:${channel.id}:${handle}`,
		});
	} catch (error) {
		logger.warn('[Admin] Handle change notice failed', { channelId: channel.id, error: error instanceof Error ? error.message : String(error) });
	}
}

/**
 * Suspends a channel: the channel itself is hidden at once (its owner still
 * sees it with a notice); a job then hides its videos and live streams.
 */
export async function suspendChannel(env: AdminServiceEnv, id: string, actorId: string, reason?: string): Promise<{ job: AdminJob }> {
	const hold = channelHold(id);
	const info: SuspensionInfo = { at: now(), by: actorId, ...(reason ? { reason } : {}) };
	const saved = await repo(env.channels).updateObject(id, (fresh) => {
		if (fresh.isDeleted) return false;
		fresh.isSuspended = true;
		fresh.suspension = info;
		applySuspensionHold(fresh as SuspendableRecord, hold);
		fresh.dateModified = now();
		return true;
	});
	if (!saved || saved.isDeleted) throw new AdminError(404, 'channel_not_found');
	await send(env, MessageType.ChannelUpdate, { channelId: id, userId: saved.userId, action: 'suspended' });
	return { job: await createJob(env, { kind: 'channel.sync-holds', targetKind: 'channel', targetId: id, actorId }) };
}

export async function unsuspendChannel(env: AdminServiceEnv, id: string, actorId: string): Promise<{ job: AdminJob }> {
	const hold = channelHold(id);
	const saved = await repo(env.channels).updateObject(id, (fresh) => {
		fresh.isSuspended = false;
		delete fresh.suspension;
		liftSuspensionHold(fresh as SuspendableRecord, hold);
		fresh.dateModified = now();
	});
	if (!saved) throw new AdminError(404, 'channel_not_found');
	await send(env, MessageType.ChannelUpdate, { channelId: id, userId: saved.userId, action: 'unsuspended' });
	return { job: await createJob(env, { kind: 'channel.sync-holds', targetKind: 'channel', targetId: id, actorId }) };
}

/**
 * Job channel.sync-holds: the channel's videos and live streams follow its
 * current suspension state, whichever action queued the job. A suspend and a
 * quick unsuspend therefore converge, whatever order their jobs run in.
 */
async function syncChannelHolds(env: AdminServiceEnv, job: AdminJob): Promise<JobOutcome> {
	const id = job.targetId;
	const channel = await repo(env.channels).getObject(id);
	if (!channel) return { done: true, result: { skipped: 'channel_not_found' } };
	const hold = channelHold(id);
	const deletedHold = deletedChannelHold(id);
	const deleted = channel.isDeleted === true;
	const suspended = channel.isSuspended === true && !deleted;
	const follow = (r: Row, h: string, on: boolean) => (on ? applySuspensionHold(r as SuspendableRecord, h) : liftSuspensionHold(r as SuspendableRecord, h));
	const mutate = (r: Row) => {
		// Both holds are always brought in line (no short-circuit)
		const suspension = follow(r, hold, suspended);
		const deletion = follow(r, deletedHold, deleted);
		return suspension || deletion;
	};
	const videoIds = await idsOf(env, 'video', { channelId: id });
	const videos = await cascade(env.videos, videoIds, mutate);
	const live = await cascadeLiveStreams(env, { channelId: id }, mutate);
	// Notifications about the channel and its videos follow its deletion (#702). On restore, a
	// video deleted on its own stays hidden. A failure throws, so the job retries.
	if (env.NOTIFICATIONS_DB) {
		const db = env.NOTIFICATIONS_DB as D1Database;
		if (deleted) await setNotificationsHidden(db, [id, ...videoIds], true);
		else {
			const records = await readMany(env.videos, videoIds);
			await setNotificationsHidden(db, [id, ...videoIds.filter((v) => records.get(v)?.isDeleted !== true)], false);
		}
	}
	// A soft-deleted channel's playlists are hidden with it (restored with it)
	const playlists = await cascade(env.playlists, await channelPlaylistIds(env, id), (r) => (r.channelId === id ? follow(r, deletedHold, deleted) : false));
	return finish(
		{ suspended, deleted, videos: videos.changed, liveStreams: live.changed, playlists: playlists.changed },
		videos.failed + live.failed + playlists.failed,
	);
}

async function removeFromProfile(env: AdminServiceEnv, userId: string, channelId: string): Promise<void> {
	await repo(env.profiles).updateObject(userId, (profile) => {
		if (!Array.isArray(profile.channels) || !profile.channels.includes(channelId)) return false;
		profile.channels = profile.channels.filter((c: string) => c !== channelId);
		return true;
	});
}

/** Gives the old owner a new main channel when the one leaving was main. */
async function promoteNextMain(env: AdminServiceEnv, userId: string, leavingId: string): Promise<string | null> {
	const ids = (await idsOf(env, 'channel', { ownerId: userId })).filter((c) => c !== leavingId);
	const owned = [...(await readMany(env.channels, ids)).values()] as unknown as OwnedChannelSummary[];
	const next = pickNewMainChannel(owned, leavingId);
	if (!next) return null;
	await repo(env.channels).updateObject(next.id, (ch) => {
		ch.isMain = true;
		ch.dateModified = now();
	});
	return next.id;
}

/**
 * Moves a channel and its videos and playlists to another videos user. The new
 * owner must have a videos profile and must not be banned (checked now); the
 * move itself is a job. Per-channel roles live with the channel and move with it.
 */
/** What a move keeps (wiki AUN-CHANNEL-CLAIM §3.3, §3.4): both off unless the admin ticks them. */
export interface TransferOptions {
	keepPreviousOwnerAsAdmin?: boolean;
	keepContactEmail?: boolean;
	/** The admin's reason, shown to the previous owner with the notice (CC-D11) */
	reason?: string;
	/** The official handle the admin ticked to give with the channel; only that one (§3.5) */
	officialHandle?: string;
	/** Whatever official handle it has: the receiver is staff, or it goes back to the owner it came from */
	anyOfficialHandle?: boolean;
	/** Move only from this owner (an accepted offer): refused with owner_changed when someone else owns it by then */
	expectedOwnerId?: string;
	/** The accepted offer this move carries out; asked under the lock whether it still stands */
	offerId?: string;
	confirm?: () => Promise<boolean>;
}

/** Whether the channel's handle keeps it: an official one, not for this receiver without the admin's tick of that handle (wiki AUN-CHANNEL-CLAIM §3.5). */
function keptByOfficialHandle(channel: Row, options: Pick<TransferOptions, 'officialHandle' | 'anyOfficialHandle'>): boolean {
	const handle = String(channel.handle ?? '').toLowerCase();
	return OFFICIAL_HANDLES.has(handle) && options.anyOfficialHandle !== true && options.officialHandle?.toLowerCase() !== handle;
}

export async function transferChannel(env: AdminServiceEnv, id: string, newOwnerId: string, actorId: string, options: TransferOptions = {}): Promise<{ job: AdminJob }> {
	const channel = await repo(env.channels).getObject(id);
	if (!channel || channel.isDeleted) throw new AdminError(404, 'channel_not_found');
	if (channel.userId === newOwnerId) throw new AdminError(409, 'already_owner');
	const target = await repo(env.profiles).getObject(newOwnerId);
	if (!target || target.isDeleted === true) throw new AdminError(404, 'new_owner_not_found');
	// A banned (suspended) videos user cannot receive a channel
	if (env.SEARCH_DB && (await readBan(env.SEARCH_DB, newOwnerId))) throw new AdminError(409, 'new_owner_banned');
	// One move of a channel at a time: a second would race the first's records
	// A broadcast on air keeps its ingest; the move would end it mid-stream
	if (await channelIsLive(env, id)) throw new AdminError(409, 'channel_is_live');
	// The receiver's tier must have room for one more channel, admin moves included (CC-D12)
	if (env.SEARCH_DB && !(await hasChannelRoom(env.SEARCH_DB as D1Database, newOwnerId))) throw new AdminError(409, 'new_owner_channel_limit');
	// Creator support stays with the person supporters chose: until CC-D10 is decided a supported channel is not moved (#1812)
	if (await channelHasSupport(env, id)) throw new AdminError(409, 'channel_has_support');
	logger.info('[Admin] Channel transfer queued', { channelId: id, newOwnerId, previousOwnerId: channel.userId ?? null, actorId });
	// Decided now, so a retried job does not re-decide from a half-moved state
	const makeMain = (await idsOf(env, 'channel', { ownerId: newOwnerId })).length === 0;
	// One move at a time, taken atomically; checks above are only cheap early answers
	const lockedAt = now();
	const refused = await takeTransferLock(env, id, lockedAt);
	if (refused) throw new AdminError(409, refused);
	let job: AdminJob;
	try {
		// Read again under the lock: another move may have finished since the read above, and the job
		// must name the owner it takes the channel from, or that owner's records stay behind
		const fresh = await repo(env.channels).getObject(id);
		if (!fresh || fresh.isDeleted) throw new AdminError(404, 'channel_not_found');
		if (options.expectedOwnerId && fresh.userId !== options.expectedOwnerId) throw new AdminError(409, 'owner_changed');
		if (fresh.userId === newOwnerId) throw new AdminError(409, 'already_owner');
		// Under the lock too: the channel may have been given the handle meanwhile
		if (keptByOfficialHandle(fresh, options)) throw new AdminError(409, 'official_handle_confirm');
		if (options.confirm && !(await options.confirm())) throw new AdminError(404, 'offer_not_found');
		job = await createJob(env, {
			kind: 'channel.transfer',
			targetKind: 'channel',
			targetId: id,
			actorId,
			params: { newOwnerId, previousOwnerId: fresh.userId ?? null, wasMain: fresh.isMain === true, makeMain, keepPreviousOwnerAsAdmin: options.keepPreviousOwnerAsAdmin === true, keepContactEmail: options.keepContactEmail === true, ...(options.reason ? { reason: options.reason } : {}), ...(options.offerId ? { offerId: options.offerId } : {}), ...(options.officialHandle ? { officialHandle: options.officialHandle } : {}), ...(options.anyOfficialHandle ? { anyOfficialHandle: true } : {}) },
		});
	} catch (error) {
		await releaseTransferLock(env, id, '', lockedAt);
		throw error;
	}
	// The move is queued: a lock that doesn't name its job yet must not answer as if it weren't (the job releases it)
	await setTransferLockJob(env, id, job.id, lockedAt).catch((error) => logger.error('[Admin] Could not name a move on its lock', { channelId: id, jobId: job.id, error: error instanceof Error ? error.message : String(error) }));
	return { job };
}

/** The channel's move job that hasn't finished, if any (indexed: admin_jobs by target). */
/**
 * The channel's open move, if any: its job id, or 'starting' in the moment between taking the lock
 * and creating the job (never an empty string, which callers would read as "no move").
 */
export async function openTransferJob(env: Pick<AdminServiceEnv, 'SEARCH_DB'>, channelId: string): Promise<string | null> {
	const lock = await readTransferLock(env, channelId);
	if (!lock || lock.status === 'succeeded' || lock.status === 'missing') return null;
	return lock.jobId || 'starting';
}

/**
 * Which of these channels are being moved, and the locks of moves that are over but not released, as a
 * statement compares them (`channel:job:taken at`): it guards its write against every other lock.
 */
export async function transferLocks(env: Pick<AdminServiceEnv, 'SEARCH_DB'>, channelIds: string[]): Promise<{ moving: Set<string>; over: string[] }> {
	const moving = new Set<string>();
	const over: string[] = [];
	await Promise.all(
		[...new Set(channelIds)].map(async (id) => {
			const lock = await readTransferLock(env, id);
			if (!lock) return;
			if (lock.status === 'succeeded' || lock.status === 'missing') over.push(`${id}:${lock.heldAs}:${lock.createdAt}`);
			else moving.add(id);
		}),
	);
	return { moving, over };
}

/** A lock with no job this old is stale: its worker died between taking it and creating the job (#1935). */
const STARTING_LOCK_MS = 10 * 60 * 1000;
/** The move job a lock started, when its worker died before naming it on the lock (idx_admin_jobs_target). */
export const STARTED_JOB_SQL = `SELECT j.id AS id, j.status AS status, json_extract(j.params, '$.offerId') AS offer_id, o.status AS offer_status
 FROM admin_jobs j LEFT JOIN channel_move_offers o ON o.id = json_extract(j.params, '$.offerId')
 WHERE j.target_kind = 'channel' AND j.target_id = ? AND j.created_at >= ? AND j.kind = 'channel.transfer' ORDER BY j.created_at DESC LIMIT 1`;

/** Lock holder of the daily re-verify's repair (reverifyRecentTransfers); it has no admin job. */
const REPAIR_LOCK_PREFIX = 'reverify:';
/** A repair's lock older than this is stale: its worker died (a scheduled run lasts 15 minutes at most). */
const REPAIR_LOCK_MS = 20 * 60 * 1000;
/** A repair starts no write later than this, so it never writes once its lock is stale; the next day's run goes on. */
const REPAIR_MAX_MS = 15 * 60 * 1000;

/** A lock with its move job, and the offer that move carries out (primary keys only). */
export const TRANSFER_LOCK_SQL = `SELECT l.job_id AS job_id, l.created_at AS created_at, j.status AS status, json_extract(j.params, '$.offerId') AS offer_id, o.status AS offer_status
 FROM channel_transfer_locks l LEFT JOIN admin_jobs j ON j.id = l.job_id LEFT JOIN channel_move_offers o ON o.id = json_extract(j.params, '$.offerId') WHERE l.channel_id = ?`;

/** A lock's move job and the offer it carries out; no job: every field is null. */
interface LockedMove {
	status: string | null;
	offer_id: string | null;
	offer_status: string | null;
}

/**
 * What a lock's move job makes of it: the job's status, or 'missing' for a move its offer no longer
 * stands for, which stops before the owner changes (runTransfer) and so holds nothing. One that
 * changed hands first has an offer that says moved.
 */
const moveLockStatus = (move: LockedMove): string | null => (move.offer_id && !offerStands(move.offer_status) ? 'missing' : move.status);

/** An offer whose move may still change hands, or did. */
const offerStands = (status: string | null | undefined): boolean => status === 'accepting' || status === 'moved';

/**
 * The channel's move lock (channel_transfer_locks, wiki AUN-CHANNEL-CLAIM §3.3) with its job's
 * status. A lock whose job succeeded or no longer exists is stale.
 */
async function readTransferLock(env: Pick<AdminServiceEnv, 'SEARCH_DB'>, channelId: string): Promise<{ jobId: string; status: string; heldAs: string; createdAt: string } | null> {
	const db = env.SEARCH_DB as D1Database | undefined;
	if (!db) return null;
	const row = await db
		.prepare(TRANSFER_LOCK_SQL)
		.bind(channelId)
		.first<{ job_id: string; created_at: string } & LockedMove>();
	if (!row) return null;
	const lock = { jobId: row.job_id, heldAs: row.job_id, createdAt: row.created_at };
	const younger = (ms: number) => Date.parse(row.created_at) > Date.now() - ms;
	if (row.job_id.startsWith(REPAIR_LOCK_PREFIX)) return { ...lock, status: younger(REPAIR_LOCK_MS) ? 'repairing' : 'missing' };
	if (row.job_id) return { ...lock, status: moveLockStatus(row) ?? 'missing' };
	// Taken, and its job not named on it yet: the job it started decides, else it is stale after a while. A young
	// lock is never read as over: the job found may be an earlier move's, started by a worker with a faster clock
	const started = await db.prepare(STARTED_JOB_SQL).bind(channelId, row.created_at).first<{ id: string } & LockedMove>();
	const status = started ? moveLockStatus(started)! : 'missing';
	if (status !== 'succeeded' && status !== 'missing') return { ...lock, jobId: started!.id, status };
	return { ...lock, status: younger(STARTING_LOCK_MS) ? 'starting' : status };
}

/**
 * Takes the channel's move lock atomically (primary key insert): two requests can't both start a
 * move. A failed move keeps its lock, so the channel can't go to a third account while records
 * still sit on the first one (finish it with Retry). Returns the refusal code, or null when taken.
 */
async function takeTransferLock(env: AdminServiceEnv, channelId: string, at: string, holder = ''): Promise<'transfer_in_progress' | 'transfer_unfinished' | null> {
	const db = env.SEARCH_DB as D1Database | undefined;
	if (!db) return null;
	const lock = await readTransferLock(env, channelId);
	if (lock) {
		if (lock.status === 'failed') return 'transfer_unfinished';
		if (lock.status !== 'succeeded' && lock.status !== 'missing') return 'transfer_in_progress';
		// Exactly the lock that was read: never one another request took over meanwhile
		await db.prepare('DELETE FROM channel_transfer_locks WHERE channel_id = ? AND job_id = ? AND created_at = ?').bind(channelId, lock.heldAs, lock.createdAt).run();
	}
	const inserted = await db
		.prepare('INSERT OR IGNORE INTO channel_transfer_locks (channel_id, job_id, created_at) VALUES (?, ?, ?)')
		.bind(channelId, holder, at)
		.run();
	return Number(inserted.meta?.changes ?? 0) === 1 ? null : 'transfer_in_progress';
}

async function setTransferLockJob(env: AdminServiceEnv, channelId: string, jobId: string, takenAt: string): Promise<void> {
	await (env.SEARCH_DB as D1Database | undefined)?.prepare(`UPDATE channel_transfer_locks SET job_id = ? WHERE channel_id = ? AND job_id = '' AND created_at = ?`).bind(jobId, channelId, takenAt).run();
}

/** Releases the lock of job `jobId`, or the one it was started under (no job named yet) if taken by `takenBy`; never a later request's. */
async function releaseTransferLock(env: AdminServiceEnv, channelId: string, jobId: string, takenBy: string): Promise<void> {
	await (env.SEARCH_DB as D1Database | undefined)
		?.prepare(`DELETE FROM channel_transfer_locks WHERE channel_id = ? AND (job_id = ? OR (job_id = '' AND created_at <= ?))`)
		.bind(channelId, jobId || null, takenBy)
		.run();
}

/** Whether the user's creator tier lets them own one more channel (the same rule as creating one). */
export async function hasChannelRoom(db: D1Database, userId: string): Promise<boolean> {
	// Read only: resolveCreator without the caller's roles would drop a super admin's automatic
	// Unlimited assignment. channelOwnerTier reads the stored assignment and writes nothing.
	const tier = await channelOwnerTier(db, userId);
	if (!tier || !tierAllowsChannels(tier)) return false;
	const max = tier.unlimited ? null : tier.maxChannels;
	return max === null || (await countChannelSlots(db, userId)) < max;
}

/**
 * Whether the channel has money attached (wiki AUN-CHANNEL-CLAIM CC-D10): a payee being set up or
 * active, a live pledge, or a creator balance that isn't zero in any currency (support_ledger by
 * channel, idx_support_ledger_channel), even when the payee is disabled or closed.
 */
export async function channelHasSupport(env: AdminServiceEnv, channelId: string): Promise<boolean> {
	const db = env.SEARCH_DB as D1Database | undefined;
	if (!db) return false;
	try {
		const row = await db
			.prepare(
				`SELECT 1 AS found FROM support_payees WHERE channel_id = ? AND status IN ('pending', 'action_needed', 'active', 'restricted')
				 UNION ALL SELECT 1 FROM support_pledges WHERE channel_id = ? AND status IN ('active', 'past_due')
				 UNION ALL SELECT 1 FROM (
				   SELECT SUM(amount) AS total FROM support_ledger
				   WHERE channel_id = ? AND account >= 'creator:' AND account < 'creator;'
				   GROUP BY account, currency HAVING total <> 0
				 ) LIMIT 1`,
			)
			.bind(channelId, channelId, channelId)
			.first<{ found: number }>();
		return !!row;
	} catch (error) {
		// Fail closed: a move must not carry support it could not check
		logger.warn('[Admin] Support check failed before a channel move', { channelId, error: error instanceof Error ? error.message : String(error) });
		return true;
	}
}

/**
 * Whether the channel is on air: a stream marked live, or a session receiving video. Exhaustive and
 * index-backed (content_ownership kind 'stream' by channel, live_sessions by channel); an incomplete
 * stream index falls back to the full R2 scan, which fails loudly rather than missing a stream.
 */
export async function channelIsLive(env: AdminServiceEnv, channelId: string): Promise<boolean> {
	const db = env.SEARCH_DB as D1Database | undefined;
	if (db) {
		const session = await db.prepare(`SELECT 1 AS live FROM live_sessions WHERE channel_id = ? AND status = 'live' LIMIT 1`).bind(channelId).first<{ live: number }>();
		if (session) return true;
	}
	const keys = await channelStreamKeys(env, channelId);
	const streams = await readMany(env.videos, keys);
	return [...streams.values()].some((s) => s.status === 'live');
}

/**
 * Every live stream record of the channel (`livestream:<id>`), deleted ones included: from the
 * ownership index (kind 'stream', idx_content_ownership_channel_live) once it is complete, else a
 * full scan of the stream records that throws if it can't finish (the job then retries).
 */
async function channelStreamKeys(env: AdminServiceEnv, channelId: string): Promise<string[]> {
	const db = env.SEARCH_DB as D1Database | undefined;
	if (db && (await isOwnershipComplete(db as never, 'stream'))) {
		const { results } = await db.prepare(`SELECT id FROM content_ownership WHERE kind = 'stream' AND channel_id = ?`).bind(channelId).all<{ id: string }>();
		return (results ?? []).map((r) => `livestream:${r.id}`);
	}
	const { keys, truncated } = await liveStreamKeysOf(env, { channelId }, MOVE_STREAM_SCAN_LIMIT);
	if (truncated) throw new Error('live stream scan incomplete; the move retries');
	return keys;
}

/**
 * The channel's live streams move to the new owner and every session of the channel that isn't
 * over is ended, confirmed by the provider: its ingest URL and key are known to the previous
 * owner, so the next Go live provisions fresh ones.
 */
async function moveLiveStreams(env: AdminServiceEnv, channelId: string, from: string | null, to: string): Promise<{ changed: number; rotated: number; failed: number }> {
	// Every stream record: stream.userId alone grants access (canManageLiveStream); from the index,
	// plus the streams the channel's sessions name, in case a record's index row lags
	const scanned = await channelStreamKeys(env, channelId);
	const db = env.SEARCH_DB as D1Database | undefined;
	const sessions = db
		? ((await db
				.prepare(`SELECT * FROM live_sessions WHERE channel_id = ? AND (status IN ('provisioned', 'live') OR (status = 'ended' AND error IS NOT NULL))`)
				.bind(channelId)
				.all<LiveSessionRow>()).results ?? [])
		: [];
	const keys = [...new Set([...scanned, ...sessions.map((s) => `livestream:${s.stream_id}`)])];
	const moved = await cascade(env.videos, keys, (s) => {
		if (s.channelId !== channelId || s.userId === to || (from && s.userId !== from)) return false;
		s.userId = to;
		return true;
	});
	// Every session that isn't over is ended, on air or not (the job only flips after checking the
	// channel isn't live, so one on air started in the last moments), and the provider must confirm:
	// the previous owner knows its ingest key. A provider that refuses fails the step, so the job retries.
	let rotated = 0;
	let failed = moved.failed;
	for (const session of sessions) {
		try {
			const ended = session.status === 'ended' ? session : await endSession(env as never, session, 'channel_transferred');
			await ensureProviderStopped(env as never, ended);
			if (session.status !== 'ended') rotated++;
		} catch (error) {
			failed++;
			logger.warn('[Admin] Live session stop failed on a channel move', { channelId, sessionId: session.id, error: error instanceof Error ? error.message : String(error) });
		}
	}
	return { changed: moved.changed, rotated, failed };
}

/** The scheduler's entries of the moved videos that are still scheduled: publish notices follow the owner. */
const scheduleBucketOf = (env: AdminServiceEnv) => ((env as Record<string, unknown>).SCHEDULED_VIDEOS ?? (env as Record<string, unknown>)['scheduled-videos']) as R2Bucket | undefined;

/** The scheduler's entry keys of the videos that are still scheduled. */
async function scheduleKeysOf(env: AdminServiceEnv, videoIds: string[]): Promise<string[]> {
	const videos = await readMany(env.videos, videoIds);
	const keys: string[] = [];
	for (const [id, video] of videos) {
		if (video.scheduledPublishStatus !== 'scheduled' || typeof video.scheduledPublishDate !== 'string') continue;
		const date = new Date(video.scheduledPublishDate);
		if (!Number.isNaN(date.getTime())) keys.push(scheduleKey(date, id));
	}
	return keys;
}

async function moveScheduleEntries(env: AdminServiceEnv, videoIds: string[], from: string | null, to: string): Promise<{ changed: number; failed: number }> {
	const bucket = scheduleBucketOf(env);
	if (!bucket) return { changed: 0, failed: 0 };
	const keys = await scheduleKeysOf(env, videoIds);
	return cascade(bucket, keys, (entry) => {
		if (entry.userId === to || (from && entry.userId !== from)) return false;
		entry.userId = to;
		return true;
	});
}

/** The channel's community posts (`posts/{channelId}/{postId}.json`); `authorId` (who wrote it) is kept. */
const postsBucketOf = (env: AdminServiceEnv) => (env as Record<string, unknown>).community_posts as R2Bucket | undefined;

/** The channel's post object keys (`posts/{channelId}/{postId}.json`, not its index). */
async function postKeysOf(bucket: R2Bucket, channelId: string): Promise<string[]> {
	const keys: string[] = [];
	let cursor: string | undefined;
	do {
		const page = await bucket.list({ prefix: `posts/${channelId}/`, limit: 1000, cursor });
		for (const o of page.objects) if (/^posts\/[^/]+\/[^/]+\.json$/.test(o.key) && !o.key.endsWith('/index.json')) keys.push(o.key);
		cursor = page.truncated ? (page as { cursor?: string }).cursor : undefined;
	} while (cursor);
	return keys;
}

async function movePosts(env: AdminServiceEnv, channelId: string, from: string | null, to: string): Promise<{ changed: number; failed: number }> {
	const bucket = postsBucketOf(env);
	if (!bucket) return { changed: 0, failed: 0 };
	const keys = await postKeysOf(bucket, channelId);
	return cascade(bucket, keys, (post) => {
		if (typeof post.id !== 'string' || post.userId === to || (from && post.userId !== from)) return false;
		post.userId = to;
		return true;
	});
}

/** The handle index entry (`channel-handles/{handle}` in channel_tabs) names the owner too. With `from`, only an entry still on them (or on nobody) moves. */
async function moveHandleEntry(env: AdminServiceEnv, channelId: string, handle: unknown, to: string, from?: string): Promise<void> {
	if (!env.channel_tabs || typeof handle !== 'string' || !handle) return;
	await repo(env.channel_tabs).updateObject(handleKey(handle), (entry) => {
		if (entry.channelId !== channelId || entry.userId === to) return false;
		if (from && entry.userId && entry.userId !== from) return false;
		entry.userId = to;
		return true;
	});
}

/**
 * Subscriptions the channel made to other channels (NOTIFICATIONS_DB channel_subscriptions, the
 * channel as subscriber) follow it to the new owner, and so does the notification bell for each
 * channel it subscribes to. The previous owner keeps their bell only where another of their
 * identities still subscribes. Read through the user index, never by subscriber_channel_id alone.
 */
/** Subscriptions moved per D1 batch (3 statements each). */
const SUBSCRIPTION_MOVE_CHUNK = 30;

async function moveChannelSubscriptions(env: AdminServiceEnv, channelId: string, from: string | null, to: string, at = Date.now()): Promise<number> {
	const db = env.NOTIFICATIONS_DB as D1Database | undefined;
	if (!db || !from) return 0;
	const { results } = await db
		.prepare('SELECT channel_id FROM channel_subscriptions WHERE user_id = ? AND subscriber_channel_id = ?')
		.bind(from, channelId)
		.all<{ channel_id: string }>();
	const targets = (results ?? []).map((r) => r.channel_id);
	// Each subscription moves with its bell in one batch (a D1 transaction): a crash between batches
	// leaves the rest on the previous owner, where the retry finds them again. Never the row first and
	// the bell later, or a retry would find nothing left to move and drop the bell.
	for (let i = 0; i < targets.length; i += SUBSCRIPTION_MOVE_CHUNK) {
		const steps: D1PreparedStatement[] = [];
		for (const target of targets.slice(i, i + SUBSCRIPTION_MOVE_CHUNK)) {
			steps.push(
				db
					.prepare(
						`INSERT OR IGNORE INTO channel_subscribers (channel_id, user_id, bell, created_at, updated_at)
						 SELECT channel_id, ?, bell, ?, ? FROM channel_subscribers WHERE channel_id = ? AND user_id = ?`,
					)
					.bind(to, at, at, target, from),
				db.prepare('UPDATE channel_subscriptions SET user_id = ? WHERE channel_id = ? AND subscriber_channel_id = ? AND user_id = ?').bind(to, target, channelId, from),
				db
					.prepare(
						`DELETE FROM channel_subscribers WHERE channel_id = ? AND user_id = ?
						 AND NOT EXISTS (SELECT 1 FROM channel_subscriptions WHERE user_id = ? AND channel_id = ?)`,
					)
					.bind(target, from, from, target),
			);
		}
		await db.batch(steps);
	}
	return targets.length;
}

/** Invitations to the channel addressed to the new owner (by account, or their account's email) close: an owner holds no member role. */
async function cancelInvitesToNewOwner(env: AdminServiceEnv, channelId: string, to: string, email: string | null): Promise<number> {
	const db = env.SEARCH_DB as D1Database | undefined;
	if (!db) return 0;
	const at = new Date().toISOString();
	const res = await db
		.prepare(
			`UPDATE channel_invites SET status = 'cancelled', responded_at = ?, invitee_email = NULL
			 WHERE channel_id = ? AND status = 'pending' AND (invitee_user_id = ? OR invitee_email = ?)`,
		)
		.bind(at, channelId, to, email)
		.run();
	return Number(res.meta?.changes ?? 0);
}

/**
 * Reads the moved records back from R2 and lists what still names the previous owner. A non-empty
 * list fails the job, so its retry runs every (idempotent) step again.
 */
async function verifyTransfer(env: AdminServiceEnv, channelId: string, from: string | null, to: string, videoIds: string[], options: { subscriptions: boolean } = { subscriptions: true }): Promise<string[]> {
	const problems: string[] = [];
	const channel = await repo(env.channels).getObject(channelId);
	if (channel && !channel.isDeleted && channel.userId !== to) problems.push('channel');
	if (channel && env.channel_tabs && typeof channel.handle === 'string' && channel.handle) {
		const entry = await repo(env.channel_tabs).getObject(handleKey(channel.handle));
		if (entry && entry.channelId === channelId && entry.userId !== to) problems.push('handle');
	}
	const newProfile = await repo(env.profiles).getObject(to);
	if (!Array.isArray(newProfile?.channels) || !newProfile.channels.includes(channelId)) problems.push('new_owner_profile');
	if (from) {
		const oldProfile = await repo(env.profiles).getObject(from);
		if (Array.isArray(oldProfile?.channels) && oldProfile.channels.includes(channelId)) problems.push('previous_owner_profile');
		const videos = await readMany(env.videos, videoIds);
		const left = [...videos.values()].filter((v) => v.channelId === channelId && v.userId === from).length;
		if (left) problems.push(`videos:${left}`);
		const onFrom = (rows: Map<string, Row>) => [...rows.values()].filter((r) => r.userId === from).length;
		const streams = onFrom(await readMany(env.videos, await channelStreamKeys(env, channelId)));
		if (streams) problems.push(`live_streams:${streams}`);
		const playlists = [...(await readMany(env.playlists, await channelPlaylistIds(env, channelId))).values()].filter((p) => p.channelId === channelId && p.userId === from).length;
		if (playlists) problems.push(`playlists:${playlists}`);
		const posts = postsBucketOf(env);
		if (posts) {
			const n = onFrom(await readMany(posts, await postKeysOf(posts, channelId)));
			if (n) problems.push(`posts:${n}`);
		}
		const schedules = scheduleBucketOf(env);
		if (schedules) {
			const n = onFrom(await readMany(schedules, await scheduleKeysOf(env, videoIds)));
			if (n) problems.push(`schedules:${n}`);
		}
		const subs = env.NOTIFICATIONS_DB as D1Database | undefined;
		if (subs && options.subscriptions) {
			const row = await subs.prepare('SELECT COUNT(*) AS n FROM channel_subscriptions WHERE user_id = ? AND subscriber_channel_id = ?').bind(from, channelId).first<{ n: number }>();
			if (Number(row?.n)) problems.push(`subscriptions:${row!.n}`);
		}
	}
	const invites = env.SEARCH_DB as D1Database | undefined;
	if (invites) {
		const email = await authEmail(env, to);
		const row = await invites
			.prepare(`SELECT COUNT(*) AS n FROM channel_invites WHERE channel_id = ? AND status = 'pending' AND (invitee_user_id = ? OR invitee_email = ?)`)
			.bind(channelId, to, email)
			.first<{ n: number }>();
		if (Number(row?.n)) problems.push(`invites:${row!.n}`);
	}
	return problems;
}

/**
 * Both owners hear about a finished move (always-on `account` notices, wiki AUN-CHANNEL-CLAIM §3.6).
 * The acting admin is never named, and nobody is told about their own action. One per job and side.
 */
async function notifyMove(env: AdminServiceEnv, job: AdminJob, channel: Row, from: string | null, to: string): Promise<void> {
	const params = channelParams('channel', channel as never);
	const actionUrl = `/channels/${job.targetId}`;
	// The admin's reason goes to the previous owner when there is one (CC-D11); invite hand-overs have none
	const reason = typeof job.params.reason === 'string' && job.params.reason.trim() ? job.params.reason.trim() : null;
	const notices: Array<[string | null, Parameters<typeof notifyTeam>[3]]> = [
		[to, { notificationKey: 'channelMovedIn', params, actionUrl, entityId: job.targetId, dedupeKey: `move:${job.id}:in` }],
		[
			from,
			{
				notificationKey: reason ? 'channelMovedOutByTeamWithReason' : 'channelMovedOutByTeam',
				params: reason ? { ...params, reason } : params,
				actionUrl,
				entityId: job.targetId,
				dedupeKey: `move:${job.id}:out`,
			},
		],
	];
	// Each notice on its own: one failing never keeps the other from going out
	for (const [recipient, notice] of notices) {
		try {
			await notifyTeam(env as never, recipient, job.actorId, notice);
		} catch (error) {
			// The move is done; a lost notice is not worth undoing or repeating it
			logger.warn('[Admin] Channel move notice failed', { channelId: job.targetId, jobId: job.id, key: notice.notificationKey, error: error instanceof Error ? error.message : String(error) });
		}
	}
	// And an email each (CC-D11): the previous owner may not open the app. Whoever accepted or offered it gets theirs too
	await queueMoveMail(env, 'moved_in', job.id);
	if (from) await queueMoveMail(env, 'moved_out', job.id);
}

/** How long after a move its records are checked again (§3.3): an old-owner write that read before the flip. */
const REVERIFY_WINDOW_MS = 48 * 60 * 60 * 1000;

/** Rows read per page by the daily re-verify */
const REVERIFY_PAGE = 100;

/** One page of finished moves, newest first, after a cursor (since, updated_at x3, id, limit); through idx_admin_jobs_status. */
export const REVERIFY_SQL = `SELECT id, target_id, params, result, updated_at FROM admin_jobs
 WHERE status = 'succeeded' AND updated_at >= ? AND kind = 'channel.transfer'
   AND (? IS NULL OR updated_at < ? OR (updated_at = ? AND id < ?))
 ORDER BY updated_at DESC, id DESC LIMIT ?`;

/** Live sessions read per page by a repair */
const REPAIR_SESSIONS_PAGE = 100;

/**
 * Daily: moves finished in the last 48 hours are verified again, and a record that went back to the
 * previous owner (an edit that read before the flip, an upload that finished after it) is moved
 * again, quietly (no second notice). Only the latest move of each channel is checked, and only
 * records still on that move's previous owner change (repairMovedChannel): whatever the new owner
 * has done since (a live stream, a new handle, their main channel) is left alone. Read through
 * idx_admin_jobs_status, a page at a time. Returns how many were checked and repaired.
 */
export async function reverifyRecentTransfers(env: AdminServiceEnv, at = Date.now()): Promise<{ checked: number; repaired: number; failed: number }> {
	const db = env.SEARCH_DB as D1Database | undefined;
	if (!db) return { checked: 0, repaired: 0, failed: 0 };
	const since = new Date(at - REVERIFY_WINDOW_MS).toISOString();
	const seen = new Set<string>();
	let checked = 0;
	let repaired = 0;
	let failed = 0;
	// Newest first, so the first row seen for a channel is its latest move
	let cursor: { updatedAt: string; id: string } | null = null;
	for (;;) {
		const page: Array<{ id: string; target_id: string; params: string; result: string | null; updated_at: string }> =
			((
				await db
					.prepare(
						REVERIFY_SQL,
					)
					.bind(since, cursor?.updatedAt ?? null, cursor?.updatedAt ?? null, cursor?.updatedAt ?? null, cursor?.id ?? null, REVERIFY_PAGE)
					.all<{ id: string; target_id: string; params: string; result: string | null; updated_at: string }>()
			).results ?? []);
		for (const row of page) {
			if (seen.has(row.target_id)) continue;
			try {
				const params = JSON.parse(row.params || '{}') as { newOwnerId: string; previousOwnerId: string | null };
				const channel = await repo(env.channels).getObject(row.target_id);
				// One that did not take the channel (lib/channelMoveOutcome.ts): the move before it is still the channel's latest
				if (moveOutcomeOfRow({ status: 'succeeded', params: row.params, result: row.result }, channel) !== 'moved') continue;
				seen.add(row.target_id);
				// Deleted, or no longer on this move's new owner (moved on, or back): nothing to check
				if (!channel || channel.isDeleted || channel.userId !== params.newOwnerId || !params.previousOwnerId) continue;
				// Being moved again: that move's own steps and verify handle its records
				if (await openTransferJob(env, row.target_id)) continue;
				checked++;
				const videoIds = await idsOf(env, 'video', { channelId: row.target_id }, { includeDeleted: true });
				const problems = await verifyTransfer(env, row.target_id, params.previousOwnerId, params.newOwnerId, videoIds, reverifyOptions(channel, params.previousOwnerId));
				if (!problems.length) continue;
				logger.warn('[Admin] A moved channel had records back on the previous owner; moving them again', { channelId: row.target_id, jobId: row.id, problems });
				if (await repairMovedChannel(env, row.target_id, params.previousOwnerId, params.newOwnerId)) repaired++;
			} catch (error) {
				failed++;
				logger.error('[Admin] Channel move re-verify failed', { jobId: row.id, channelId: row.target_id, error: error instanceof Error ? error.message : String(error) });
			}
		}
		if (page.length < REVERIFY_PAGE) break;
		const last = page[page.length - 1];
		cursor = { updatedAt: last.updated_at, id: last.id };
	}
	return { checked, repaired, failed };
}

/** A previous owner still on the team may subscribe as the channel: those subscriptions are theirs, not left behind. */
function reverifyOptions(channel: Row, from: string): { subscriptions: boolean } {
	return { subscriptions: !(Array.isArray(channel.members) && channel.members.some((m: { userId?: string } | null) => m?.userId === from)) };
}

/** The channel moved on (or was deleted) while a repair ran: what is left is that move's business. */
class RepairSuperseded extends Error {}

/**
 * The re-verify's repair: moves the records still on `from` to `to`, and nothing else. Unlike the
 * move job it never flips the channel, ends the new owner's live sessions, picks a main channel for
 * either owner or sends notices. A stream record found back on `from` moves, and only that stream's
 * open sessions that aren't the new owner's end.
 *
 * It holds the channel's move lock, so no move can start while it writes, and it checks before every
 * write that the channel is still on `to`. A channel that moved on, or is being moved, is left alone:
 * false, with nothing reported. True when it repaired the channel.
 */
async function repairMovedChannel(env: AdminServiceEnv, id: string, from: string, to: string): Promise<boolean> {
	const holder = `${REPAIR_LOCK_PREFIX}${crypto.randomUUID()}`;
	const started = Date.now();
	if (await takeTransferLock(env, id, now(), holder)) return false;
	try {
		await repairUnderLock(env, id, from, to, started + REPAIR_MAX_MS);
		return true;
	} catch (error) {
		if (error instanceof RepairSuperseded) {
			logger.info('[Admin] A moved channel moved on during its repair; left to that move', { channelId: id });
			return false;
		}
		throw error;
	} finally {
		// Only this repair's own lock, never one a later move took
		await (env.SEARCH_DB as D1Database | undefined)
			?.prepare('DELETE FROM channel_transfer_locks WHERE channel_id = ? AND job_id = ?')
			.bind(id, holder)
			.run()
			.catch((error) => logger.error('[Admin] Could not release a repair lock; it expires by itself', { channelId: id, error: error instanceof Error ? error.message : String(error) }));
	}
}

async function repairUnderLock(env: AdminServiceEnv, id: string, from: string, to: string, until: number): Promise<void> {
	/** The channel, still on the new owner, while the lock still holds; asked before every write. */
	const current = async (): Promise<Row> => {
		if (Date.now() > until) throw new Error('The repair ran out of time; the next run goes on');
		const channel = await repo(env.channels).getObject(id);
		if (!channel || channel.isDeleted || channel.userId !== to) throw new RepairSuperseded();
		return channel;
	};
	await current();
	// Read under the lock, as it was when the checks ran may be old by now
	const videoIds = await idsOf(env, 'video', { channelId: id }, { includeDeleted: true });
	await current();
	await repo(env.profiles).updateObject(to, (profile) => {
		const list: string[] = Array.isArray(profile.channels) ? profile.channels : [];
		if (list.includes(id)) return false;
		profile.channels = [...list, id];
		return true;
	});
	await current();
	await removeFromProfile(env, from, id);
	await moveHandleEntry(env, id, (await current()).handle, to, from);
	await current();
	const videos = await cascade(env.videos, videoIds, (v) => {
		if (v.channelId !== id || v.userId !== from) return false;
		v.userId = to;
		keepImporter(v, from);
		return true;
	});
	await current();
	const schedules = await moveScheduleEntries(env, videoIds, from, to);
	const onFrom = [...(await readMany(env.videos, await channelStreamKeys(env, id))).entries()].filter(([, s]) => s.channelId === id && s.userId === from).map(([key]) => key);
	await current();
	const streams = await cascade(env.videos, onFrom, (s) => {
		if (s.channelId !== id || s.userId !== from) return false;
		s.userId = to;
		return true;
	});
	const sessionsFailed = await endLeftSessions(env, id, to, new Set(onFrom.map((key) => key.replace(/^livestream:/, ''))), current);
	const playlistIds = await channelPlaylistIds(env, id);
	await current();
	const playlists = await cascade(env.playlists, playlistIds, (p) => {
		if (p.channelId !== id || p.userId !== from) return false;
		p.userId = to;
		return true;
	});
	await current();
	const posts = await movePosts(env, id, from, to);
	const options = reverifyOptions(await current(), from);
	if (options.subscriptions) await moveChannelSubscriptions(env, id, from, to);
	// An invitation to the new owner written as the channel flipped: an owner holds no member role
	const email = await authEmail(env, to);
	await current();
	await cancelInvitesToNewOwner(env, id, to, email);
	const failed = videos.failed + schedules.failed + streams.failed + sessionsFailed + playlists.failed + posts.failed;
	if (failed) throw new Error(`${failed} record(s) could not be moved back to the new owner`);
	const problems = await verifyTransfer(env, id, from, to, videoIds, options);
	if (!problems.length) return;
	// Not a failure when the channel moved on while it was read
	await current();
	throw new Error(`Still on the previous owner after the repair: ${problems.join(', ')}`);
}

/**
 * Ends the open sessions of streams a repair moved, a page at a time, and returns how many could not
 * be. Never a session of the new owner's (owner_id): they started it after the move, and the previous
 * owner can't read its key without a role on the channel (liveTierGate).
 */
async function endLeftSessions(env: AdminServiceEnv, channelId: string, to: string, streamIds: Set<string>, current: () => Promise<Row>): Promise<number> {
	const db = env.SEARCH_DB as D1Database | undefined;
	if (!db || !streamIds.size) return 0;
	let failed = 0;
	let after = '';
	for (;;) {
		const page: LiveSessionRow[] =
			(
				await db
					.prepare(
						`SELECT * FROM live_sessions WHERE channel_id = ? AND status IN ('provisioned', 'live') AND (owner_id IS NULL OR owner_id <> ?) AND id > ? ORDER BY id LIMIT ?`,
					)
					.bind(channelId, to, after, REPAIR_SESSIONS_PAGE)
					.all<LiveSessionRow>()
			).results ?? [];
		for (const session of page) {
			if (!streamIds.has(session.stream_id)) continue;
			await current();
			try {
				await ensureProviderStopped(env as never, await endSession(env as never, session, 'channel_transferred'));
			} catch (error) {
				failed++;
				logger.warn('[Admin] Live session stop failed on a move repair', { channelId, sessionId: session.id, error: error instanceof Error ? error.message : String(error) });
			}
		}
		if (page.length < REPAIR_SESSIONS_PAGE) return failed;
		after = page[page.length - 1].id;
	}
}

/** An upload whose file has not arrived: started, or asked to be uploaded again. */
function isUnfinishedUpload(v: Row): boolean {
	if (v.isDeleted || v.abandoned) return false;
	return v.uploadStatus === 'initiated' || v.uploadStatus === 'uploading' || (v.uploadStatus === 'failed' && v.processingIssue?.kind === 'needs_reupload');
}

/**
 * An admin's import whose file has not arrived. It is not the owner's upload, so it goes on wherever its video goes. Marked when
 * it is opened: its file may start hours later, after the importing computer encoded it (a record from before the mark says so
 * only once the file has started).
 */
const isUnfinishedImport = (v: Row): boolean => (v.adminImport === true || v.tusUpload?.adminImport === true) && isUnfinishedUpload(v);

/** An import into the admin's own channel names no uploader: with another owner on the record, only this says whose upload it is (tusProxy.ts resolveSession). */
function keepImporter(v: Row, from: string | null | undefined): void {
	if (from && !v.uploadedBy && isUnfinishedImport(v)) v.uploadedBy = from;
}

/** The same end the upload reaper gives an upload nobody finishes (lib/uploads/reaper.ts): every upload path refuses it. */
function stopUpload(v: Row, by: string): void {
	const at = now();
	v.abandoned = { at, reason: 'The channel moved to another account', by, bunnyDeleted: false };
	v.isDeleted = true;
	v.deletedAt = at;
	v.uploadStatus = 'failed';
	delete v.tusUpload;
}

/** What arrived of stopped uploads goes: our own parts, Bunny's copy, the file's claim. Marked done per video, so a retry does the rest. */
async function discardUploads(env: AdminServiceEnv, ids: string[], uploaderId: string | null): Promise<{ done: number; failed: number }> {
	let done = 0;
	let failed = 0;
	await eachLimited(ids, 4, async (id) => {
		try {
			const video = await repo(env.videos).getObject(id);
			if (!video?.abandoned) return;
			await deleteOriginal(env as never, id);
			const ref = bunnyRef(video as never);
			if (ref) {
				const b = await bunny(env, video);
				if (!b) throw new Error('Bunny Stream is unavailable');
				try {
					await b.client.deleteVideo(b.libraryId, ref);
				} catch (error) {
					// Already gone from Bunny
					if (!/status: 404/.test(error instanceof Error ? error.message : String(error))) throw error;
				}
			}
			if (video.uploadFingerprint && env.global_settings) await releaseClaimFor(env.global_settings as never, video.uploadFingerprint, id);
			let marked = false;
			let refund = false;
			const saved = await repo(env.videos).updateObject(id, (fresh) => {
				marked = !!fresh.abandoned && fresh.abandoned.bunnyDeleted !== true;
				refund = false;
				if (marked) {
					fresh.abandoned.bunnyDeleted = true;
					// Once only, and never a session that was not counted (lib/uploads/lifecycle.ts)
					refund = claimSessionRefund(fresh, new Date().toISOString());
				}
				return marked;
			});
			// The stopped upload gives its session back to the account it was counted against
			// (only once the mark is stored: a record gone between attempts gives nothing back)
			if (saved && marked && refund && uploaderId) await refundUploadSession(env.SEARCH_DB as D1Database | undefined, uploaderId, video.dateCreated, { source: 'sweep' }).catch(() => false);
			done++;
		} catch (error) {
			failed++;
			logger.warn('[Admin] A stopped upload could not be discarded yet', { videoId: id, error: error instanceof Error ? error.message : String(error) });
		}
	});
	return { done, failed };
}

/** Whether a move took the channel to its new owner on any attempt, as far as this run knows (null: cannot say). */
interface MoveState {
	changedHands: boolean | null;
}

/**
 * Job channel.transfer. Every step is idempotent, so a retry finishes a partial move. Every exit says
 * whether the channel changed hands (lib/channelMoveOutcome.ts): on the result, or, when a step fails,
 * on the job's row, which a job that gives up keeps.
 */
async function runTransfer(env: AdminServiceEnv, job: AdminJob): Promise<JobOutcome> {
	// What an earlier run of this job already knew
	const state: MoveState = { changedHands: job.result?.changedHands === true ? true : null };
	try {
		const outcome = await transferSteps(env, job, state);
		return !('done' in outcome) || !outcome.done ? outcome : { ...outcome, result: { ...outcome.result, changedHands: state.changedHands } };
	} catch (error) {
		// Best effort: a job without the field counts as one that may have moved
		if (state.changedHands !== null)
			await (env.SEARCH_DB as D1Database | undefined)
				// A "no" never replaces what another delivery of this job wrote
				?.prepare(state.changedHands ? 'UPDATE admin_jobs SET result = ? WHERE id = ?' : 'UPDATE admin_jobs SET result = ? WHERE id = ? AND result IS NULL')
				.bind(JSON.stringify({ changedHands: state.changedHands }), job.id)
				.run()
				.catch((e: unknown) => logger.warn('[Admin] Could not note on a move whether it changed hands', { jobId: job.id, error: e instanceof Error ? e.message : String(e) }));
		throw error;
	}
}

async function transferSteps(env: AdminServiceEnv, job: AdminJob, state: MoveState): Promise<JobOutcome> {
	const id = job.targetId;
	const { newOwnerId, previousOwnerId, wasMain, makeMain, keepContactEmail, keepPreviousOwnerAsAdmin, offerId } = job.params as { newOwnerId: string; previousOwnerId: string | null; wasMain: boolean; makeMain: boolean; keepContactEmail?: boolean; keepPreviousOwnerAsAdmin?: boolean; offerId?: string };
	const handles = job.params as Pick<TransferOptions, 'officialHandle' | 'anyOfficialHandle'>;
	let stopped = false;
	let kept = false;
	// An owner's move: whether its offer still stands, read before the channel. The mark covers what changes after
	const stands = offerId ? offerStands((await env.SEARCH_DB!.prepare('SELECT status FROM channel_move_offers WHERE id = ?').bind(offerId).first<{ status: string }>())?.status) : true;
	// Stopped (an erasure of one of its people, lib/channelMoveData.ts), or no longer the channel of the owner who offered it
	const stops = (channel: Row) => !!offerId && channel.userId !== newOwnerId && (!stands || channel.moveStopped === offerId || channel.userId !== previousOwnerId);
	const skip = async (skipped: string): Promise<JobOutcome> => {
		await releaseTransferLock(env, id, job.id, job.createdAt);
		return { done: true, result: { skipped } };
	};
	const before = await repo(env.channels).getObject(id);
	// Gone: an earlier run of this job may have moved it first
	if (before && state.changedHands === null) state.changedHands = before.userId === newOwnerId;
	// Before anything that can fail: a move with nothing to do never ends as a failed job
	if (!before || before.isDeleted) return skip(before ? 'channel_deleted' : 'channel_not_found');
	if (stops(before)) return skip('stopped');
	const keepAsAdmin = keepPreviousOwnerAsAdmin === true && !!previousOwnerId && previousOwnerId !== newOwnerId;
	let keptAsAdmin = false;
	// The sign-in account's email (null: no account yet, e.g. an invite on its way). Auth unreadable: the job retries
	const newOwnerEmail = await authEmail(env, newOwnerId);
	// Every playlist must be findable before the flip: a rebuilding index makes the job retry, not stop half-way
	await channelPlaylistIds(env, id);
	// A broadcast that started after the request: wait for it to end (the job retries with backoff).
	// Only before the flip; once the channel is on the new owner the remaining steps must finish.
	if (before.userId !== newOwnerId) {
		if (await channelIsLive(env, id)) throw new Error('channel_is_live: the move waits for the broadcast to end');
		// Support set up after the request: support never moves with a channel unless an admin decides (CC-D10)
		if (await channelHasSupport(env, id)) throw new Error('channel_has_support: support was set up after the move was requested');
	}
	// From here a failure cannot tell whether the write landed: unknown until it answers, and an earlier
	// run's "no" goes first
	if (state.changedHands === false) {
		state.changedHands = null;
		await (env.SEARCH_DB as D1Database | undefined)?.prepare('UPDATE admin_jobs SET result = NULL WHERE id = ?').bind(job.id).run();
	}
	const saved = await repo(env.channels).updateObject(id, (fresh) => {
		stopped = false;
		kept = false;
		if (fresh.isDeleted) return false;
		if (fresh.userId === newOwnerId) return false;
		// Given an official handle since the move was queued
		if (keptByOfficialHandle(fresh, handles)) {
			kept = true;
			return false;
		}
		// The mark stays until another move, so this job run again (a retry, a second delivery) stops again
		if (stops(fresh)) {
			stopped = true;
			return false;
		}
		delete fresh.moveStopped;
		fresh.userId = newOwnerId;
		fresh.isMain = makeMain;
		// The previous owner's addresses: an older record's copy of the account email, and the public contact
		delete fresh.email;
		if (!keepContactEmail) delete fresh.contactEmail;
		fresh.transferredAt = now();
		// Owners hold no member role: a new owner who was a member loses that entry
		if (Array.isArray(fresh.members)) fresh.members = fresh.members.filter((m: { userId?: string }) => m?.userId !== newOwnerId);
		// Kept on as channel admin when the admin chose it (§3.4); otherwise the previous owner loses access
		if (keepAsAdmin) {
			const members: Array<{ userId?: string; role?: string }> = Array.isArray(fresh.members) ? fresh.members : [];
			fresh.members = [...members.filter((m) => m?.userId !== previousOwnerId), { userId: previousOwnerId, role: 'admin', addedBy: job.actorId, addedAt: now() }];
			keptAsAdmin = true;
		}
		fresh.dateModified = now();
		return true;
	});
	if (saved && state.changedHands === null) state.changedHands = saved.userId === newOwnerId;
	if (stopped) return skip('stopped');
	if (kept) return skip('official_handle');
	if (!saved || saved.isDeleted) return skip(saved ? 'channel_deleted' : 'channel_not_found');
	await repo(env.profiles).updateObject(newOwnerId, (profile) => {
		const list: string[] = Array.isArray(profile.channels) ? profile.channels : [];
		if (list.includes(id)) return false;
		profile.channels = [...list, id];
		return true;
	});
	if (previousOwnerId) {
		await removeFromProfile(env, previousOwnerId, id);
		if (wasMain) await promoteNextMain(env, previousOwnerId, id);
	}
	await moveHandleEntry(env, id, saved.handle, newOwnerId);
	if (keptAsAdmin) await recordTeamActivity(env as never, undefined, [{ channelId: id, actorId: job.actorId, action: 'transfer_kept_old_owner', targetUserId: previousOwnerId, newRole: 'admin' }]);
	// Every video, soft-deleted ones included (a restore must not hand one back to the previous owner).
	// Only records on the previous owner move; any other owner is an anomaly, left and counted.
	const videoIds = await idsOf(env, 'video', { channelId: id }, { includeDeleted: true });
	let anomalies = 0;
	// The previous owner's own unfinished uploads stop with the move, in the write that moves the record;
	// one who stays on the team with the right to upload goes on as a member
	const uploadsOn = !!previousOwnerId && can(channelRoleOf(saved as never, previousOwnerId), 'video.upload');
	const stopMark = `channel-move:${job.id}`;
	const stoppedUploads = new Set<string>();
	const videos = await cascade(env.videos, videoIds, (v) => {
		stoppedUploads.delete(v.id);
		if (v.abandoned?.by === stopMark && v.abandoned.bunnyDeleted !== true) stoppedUploads.add(v.id);
		if (v.userId === newOwnerId) return false;
		if (previousOwnerId && v.userId !== previousOwnerId) {
			anomalies++;
			return false;
		}
		v.userId = newOwnerId;
		keepImporter(v, previousOwnerId);
		if (previousOwnerId && !v.uploadedBy && isUnfinishedUpload(v)) {
			if (uploadsOn) v.uploadedBy = previousOwnerId;
			else {
				stopUpload(v, stopMark);
				stoppedUploads.add(v.id);
			}
		}
		return true;
	});
	const discarded = await discardUploads(env, [...stoppedUploads], previousOwnerId);
	const schedules = await moveScheduleEntries(env, videoIds, previousOwnerId, newOwnerId);
	const live = await moveLiveStreams(env, id, previousOwnerId, newOwnerId);
	const playlists = await cascade(env.playlists, await channelPlaylistIds(env, id), (p) => {
		if (p.channelId !== id || p.userId === newOwnerId) return false;
		p.userId = newOwnerId;
		return true;
	});
	const posts = await movePosts(env, id, previousOwnerId, newOwnerId);
	const subscriptions = await moveChannelSubscriptions(env, id, previousOwnerId, newOwnerId);
	// The new owner was erased meanwhile (their profile goes before the erasure's last look at their subscriptions)
	if (subscriptions && !(await repo(env.profiles).getObject(newOwnerId))) await eraseUserSubscriptions(env.NOTIFICATIONS_DB as D1Database, newOwnerId);
	const invitesCancelled = await cancelInvitesToNewOwner(env, id, newOwnerId, newOwnerEmail);
	const collaborationsCancelled = env.SEARCH_DB ? await cancelInvitationsOfMovedChannel(env.SEARCH_DB as never, id, Date.parse(saved.transferredAt) || new Date(job.createdAt).getTime()) : 0;
	const failed = videos.failed + discarded.failed + schedules.failed + live.failed + playlists.failed + posts.failed;
	const result = { videos: videos.changed, uploadsStopped: discarded.done, schedules: schedules.changed, liveStreams: live.changed, liveSessionsEnded: live.rotated, playlists: playlists.changed, posts: posts.changed, subscriptions, invitesCancelled, collaborationsCancelled, anomalies, previousOwnerId };
	if (failed === 0) {
		const problems = await verifyTransfer(env, id, previousOwnerId, newOwnerId, videoIds);
		if (problems.length) throw new Error(`Channel move verify found records on the previous owner (${problems.join(', ')}); retrying`);
		await releaseTransferLock(env, id, job.id, job.createdAt);
		await send(env, MessageType.ChannelUpdate, { channelId: id, userId: newOwnerId, previousOwnerId, action: 'transferred' });
		await notifyMove(env, job, saved, previousOwnerId, newOwnerId);
	}
	return finish(result, failed);
}

/**
 * Deletes a video's stored data, media and per-video records (the privacy-erase
 * path). Idempotent: a video already gone from R2 or Bunny counts as erased.
 * `strict` (jobs) throws when Bunny or the notification cleanup fails, so the
 * job retries instead of leaving media behind.
 */
async function purgeVideo(
	env: AdminServiceEnv,
	videoId: string,
	video: Row | null,
	bunnyClient?: { client: BunnyStreamClient; libraryId: number } | null,
	opts: { strict?: boolean; keepReferences?: boolean } = { strict: true },
): Promise<void> {
	// The record names the Bunny library and the schedule entry: read it before it is gone
	const stored = (await repo(env.videos).getObject(videoId).catch(() => null)) as Row | null;
	const hints: LibraryHints | null = video?.bunnyLibraryId || video?.playUrl ? video : (stored ?? video);
	const record = stored ?? video;
	// Bunny Storage thumbnails before the record: the record names an admin upload, and a retry
	// after a storage failure must still find it (lib/admin/purgeCopies.ts)
	try {
		await eraseVideoImages(env as never, videoId, record);
	} catch (error) {
		logger.warn('[Admin] Video thumbnails erase failed', { videoId, error: error instanceof Error ? error.message : String(error) });
		if (opts.strict) throw error;
	}
	await env.videos.delete(videoId);
	// Subtitles, the upload marker and the scheduler entry name the uploader: they go with the video
	try {
		await deleteVideoSideRecords(env as never, videoId, stored ?? video);
	} catch (error) {
		logger.warn('[Admin] Video side records delete failed', { videoId, error: error instanceof Error ? error.message : String(error) });
		if (opts.strict) throw error;
	}
	try {
		await eraseCaptionJobs(env as never, videoId);
	} catch (error) {
		logger.warn('[Admin] Video caption jobs erase failed', { videoId, error: error instanceof Error ? error.message : String(error) });
		if (opts.strict) throw error;
	}
	// R2 renditions (epic #687), both buckets; strict jobs retry when it fails
	try {
		await purgeVideoMedia(env as unknown as MediaEnv, videoId);
	} catch (error) {
		logger.warn('[Admin] R2 media delete failed', { videoId, error: error instanceof Error ? error.message : String(error) });
		if (opts.strict) throw error;
	}
	// Bunny's id of the video; none when Bunny holds no copy (nothing to delete there)
	const bunnyId = bunnyRef({ id: videoId, ...((stored ?? video ?? {}) as object) } as never);
	const b = !bunnyId ? null : bunnyClient === undefined ? await bunny(env, hints) : bunnyClient;
	if (bunnyId && !b && opts.strict) throw new Error('Bunny Stream is unavailable');
	if (b && bunnyId) {
		try {
			await b.client.deleteVideo(b.libraryId, bunnyId);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			// Already gone from Bunny: nothing left to erase there
			if (!/status: 404/.test(message)) {
				logger.warn('[Admin] Bunny Stream delete failed', { videoId, error: message });
				if (opts.strict) throw new Error(`Bunny Stream delete failed for ${videoId}: ${message}`);
			}
		}
	}
	if (env.NOTIFICATIONS_DB) {
		try {
			await env.NOTIFICATIONS_DB.batch([
				env.NOTIFICATIONS_DB.prepare('DELETE FROM notifications WHERE entity_id = ?').bind(videoId),
				env.NOTIFICATIONS_DB.prepare('DELETE FROM liked_videos WHERE video_id = ?').bind(videoId),
			]);
		} catch (error) {
			logger.warn('[Admin] Notification cleanup failed', { videoId, error: error instanceof Error ? error.message : String(error) });
			if (opts.strict) throw error;
		}
	}
	await send(env, MessageType.VideoDelete, { videoId, userId: video?.userId, channelId: video?.channelId, reason: 'admin' });
	// Last (a rebuilding playlist index must not hold up the rest): the id in its channel's sections
	// and playlists (lib/admin/purgeCopies.ts lists where every copy lives). A channel purge deletes
	// those themselves (keepReferences)
	if (opts.keepReferences) return;
	try {
		await dropVideoReferences(env as never, videoId, (record?.channelId as string | undefined) ?? null);
	} catch (error) {
		logger.warn('[Admin] Video references erase failed', { videoId, error: error instanceof Error ? error.message : String(error) });
		if (opts.strict) throw error;
	}
}

/** The CSAM takedown's final purge (lib/csam/contain.ts): strict, after the evidence copy. */
export async function purgeVideoForCsam(env: AdminServiceEnv, videoId: string, channelId: string | null): Promise<void> {
	await finalizeDuplicatePurge(env as never, videoId, false);
	const stored = (await repo(env.videos).getObject(videoId).catch(() => null)) as Row | null;
	// Deleted with its account meanwhile: what that erasure wrote down (lib/privacy/erase-targets.ts)
	const erased = stored ? null : await erasedRecord(env.SEARCH_DB as never, { kind: 'video', id: videoId });
	await purgeVideo(env, videoId, stored ?? { ...(erased ?? {}), channelId }, undefined, { strict: true, keepReferences: true });
	// The id in its channel's sections and playlists. Not now (a rebuilding index): its own purge job does
	// it, so the takedown and its ban never wait. On a retry the record is gone and the case says whose it was
	const channel = (stored?.channelId as string | undefined) ?? channelId;
	if (!channel) return;
	try {
		await dropVideoReferences(env as never, videoId, channel);
	} catch (error) {
		logger.warn('[Admin] References of a taken-down video are left to its purge job', { videoId, error: error instanceof Error ? error.message : String(error) });
		await createJob(env, { kind: 'video.purge', targetKind: 'video', targetId: videoId, actorId: 'system', params: { userId: null, channelId: channel, referencesOnly: true } });
	}
}

/** What a soft delete changed on the record, so a restore can put it back. */
interface AdminDeletionMark {
	at: string;
	by: string;
	reason?: string;
	wasMain?: boolean;
}

const cleanReason = (reason?: string | null) => (reason?.trim() ? reason.trim().slice(0, 1000) : undefined);

/** A pending deletion that can still be restored (or 404/409). */
async function restorable(env: AdminServiceEnv, kind: AdminDeletionKind, id: string): Promise<AdminDeletion> {
	const deletion = await pendingDeletion(env.SEARCH_DB!, kind, id);
	if (!deletion) throw new AdminError(404, 'deletion_not_found');
	if (deletion.purgeStartedAt) throw new AdminError(409, 'purge_in_progress', 'Permanent deletion has started; it can no longer be restored');
	return deletion;
}

/**
 * Soft-deletes a channel (restorable for 30 days; lib/admin/deletions.ts): the
 * record is marked deleted and held hidden at once, it leaves its owner's
 * profile (another channel becomes main), and a job hides its videos, live
 * streams and playlists. Its handle stays reserved, so a restore gets it
 * back. Nothing is erased until the cleanup purges it.
 */
export async function deleteChannel(env: AdminServiceEnv, id: string, actorId: string, reason?: string): Promise<{ deletion: AdminDeletion; job: AdminJob }> {
	const channel = await repo(env.channels).getObject(id);
	if (!channel || channel.isDeleted) throw new AdminError(404, 'channel_not_found');
	const at = now();
	const mark: AdminDeletionMark = { at, by: actorId, ...(cleanReason(reason) ? { reason: cleanReason(reason) } : {}), wasMain: channel.isMain === true };
	const saved = await repo(env.channels).updateObject(id, (fresh) => {
		if (fresh.isDeleted) return false;
		fresh.isDeleted = true;
		fresh.deletedAt = at;
		fresh.deletedBy = actorId;
		fresh.adminDeletion = { ...mark, wasMain: fresh.isMain === true };
		applySuspensionHold(fresh as SuspendableRecord, deletedChannelHold(id));
		fresh.isMain = false;
		fresh.dateModified = at;
		return true;
	});
	if (!saved || saved.adminDeletion?.at !== at) throw new AdminError(404, 'channel_not_found');
	const deletion = await recordDeletion(env.SEARCH_DB!, {
		kind: 'channel',
		id,
		title: channel.name ?? channel.handle ?? id,
		ownerId: channel.userId ?? null,
		channelId: id,
		deletedBy: actorId,
		reason: mark.reason,
		deletedAt: at,
	});
	if (channel.userId) {
		await removeFromProfile(env, channel.userId, id);
		if (channel.isMain) await promoteNextMain(env, channel.userId, id);
	}
	await send(env, MessageType.ChannelUpdate, { channelId: id, userId: channel.userId, action: 'deleted' });
	return { deletion, job: await createJob(env, { kind: 'channel.sync-holds', targetKind: 'channel', targetId: id, actorId }) };
}

/** Restores a soft-deleted channel: back on its owner's profile (main again if they have none), un-hidden with its content. */
export async function restoreChannel(env: AdminServiceEnv, id: string, actorId: string): Promise<{ job: AdminJob }> {
	await restorable(env, 'channel', id);
	let mark: AdminDeletionMark | undefined;
	const saved = await repo(env.channels).updateObject(id, (fresh) => {
		mark = fresh.adminDeletion as AdminDeletionMark | undefined;
		fresh.isDeleted = false;
		delete fresh.deletedAt;
		delete fresh.deletedBy;
		delete fresh.adminDeletion;
		liftSuspensionHold(fresh as SuspendableRecord, deletedChannelHold(id));
		fresh.dateModified = now();
	});
	if (!saved) throw new AdminError(404, 'channel_not_found');
	await removeDeletion(env.SEARCH_DB!, 'channel', id);
	if (saved.userId) {
		await repo(env.profiles)
			.updateObject(saved.userId, (profile) => {
				const list: string[] = Array.isArray(profile.channels) ? profile.channels : [];
				if (list.includes(id)) return false;
				profile.channels = [...list, id];
				return true;
			})
			.catch((error) => logger.warn('[Admin] Could not put the restored channel back on its profile', { channelId: id, error: error instanceof Error ? error.message : String(error) }));
		if (mark?.wasMain) {
			const others = (await idsOf(env, 'channel', { ownerId: saved.userId })).filter((c) => c !== id);
			const hasMain = [...(await readMany(env.channels, others)).values()].some((c) => c.isMain === true && c.isDeleted !== true);
			if (!hasMain) {
				await repo(env.channels).updateObject(id, (ch) => {
					if (ch.isMain === true) return false;
					ch.isMain = true;
					return true;
				});
			}
		}
	}
	await send(env, MessageType.ChannelUpdate, { channelId: id, userId: saved.userId, action: 'restored' });
	return { job: await createJob(env, { kind: 'channel.sync-holds', targetKind: 'channel', targetId: id, actorId }) };
}

/** Playlist objects scanned per channel.purge step (playlists have no per-channel index). */
const PLAYLIST_SCAN_STEP = 500;

/**
 * Job channel.purge: erases a deleted channel's videos and content, in steps.
 * Step 1 erases the videos (found through the ownership index) and the posts
 * and sections (prefix deletes). Then the playlists bucket is scanned in
 * bounded steps, each a fresh job delivery, so no single run is long and a
 * large bucket is never cut off. Idempotent: a retried step redoes only itself.
 */
async function purgeChannel(env: AdminServiceEnv, job: AdminJob): Promise<JobOutcome> {
	const id = job.targetId;
	const p = job.params;
	const userId = (p.userId as string | null) ?? null;
	if (p.stage !== 'playlists') {
		const channel = await repo(env.channels).getObject(id);
		if (channel && channel.isDeleted !== true) return { done: true, result: { skipped: 'channel_not_deleted' } };
		if (channel && env.channel_tabs) {
			// The handle stayed reserved while the channel could be restored
			await releaseHandle(env.channel_tabs, channel.handle, id);
			await dropHandleHistory(env.channel_tabs, id);
			await env.channel_tabs.delete(`channel-tabs/${id}`);
		}
		const videoIds = await idsOf(env, 'video', { channelId: id });
		let failed = 0;
		let held = 0;
		let taken: PartTaken | null = null;
		await eachLimited(videoIds, 6, async (videoId) => {
			try {
				// Each video is deleted from its own Bunny library; one under a takedown case waits for it
				const purged = await unlessUnderCase(env.SEARCH_DB as never, job, [{ kind: 'video', id: videoId }], async () => {
					await purgeVideo(env, videoId, { userId, channelId: id }, undefined, { strict: true, keepReferences: true });
					await finalizeDuplicatePurge(env as never, videoId, false);
				});
				if (!purged) held++;
			} catch (error) {
				// Another run of this job has it: the others go on, then the job waits
				if (error instanceof PartTaken) {
					if (!taken || error.until > taken.until) taken = error;
					return;
				}
				failed++;
				logger.warn('[Admin] Video purge failed', { videoId, error: error instanceof Error ? error.message : String(error) });
			}
		});
		if (failed > 0) return finish({ videos: videoIds.length - failed }, failed);
		if (taken) throw taken;
		// Post images first (Bunny Storage, the channel's upload folder; #699): a failure retries this step
		let postImages = 0;
		let removed = { posts: 0, sections: 0 };
		const purged = await unlessUnderCase(env.SEARCH_DB as never, job, [{ kind: 'channel', id }], async () => {
			postImages = await eraseChannelPostImages(env as never, id);
			removed = await removeChannelPostsAndSections(env, id);
		});
		if (!purged || held) return underCase(job);
		if (env.SEARCH_DB) await env.SEARCH_DB.batch([
			env.SEARCH_DB.prepare('DELETE FROM duplicate_scan_state WHERE channel_id = ?').bind(id),
			env.SEARCH_DB.prepare('DELETE FROM duplicate_groups WHERE channel_id = ?').bind(id),
		]);
		if (env.SEARCH_DB) await purgeChannelCollaborations(env.SEARCH_DB as never, id);
		const { posts, sections } = removed;
		const result = { videos: videoIds.length, posts, sections, postImages };
		return { done: false, params: { ...p, stage: 'playlists', ...result, playlists: 0, scanned: 0 }, result };
	}
	const step = await softDeleteChannelObjectsStep(env.playlists, id, { cursor: p.cursor as string | undefined, budget: PLAYLIST_SCAN_STEP, hard: true });
	// A failed write retries this step (from its own cursor), never skips it
	if (step.failed > 0) return finish({ playlists: p.playlists, cursor: p.cursor ?? null }, step.failed);
	const result = { videos: p.videos, posts: p.posts, sections: p.sections, playlists: Number(p.playlists ?? 0) + step.removed, scanned: Number(p.scanned ?? 0) + step.scanned };
	if (step.cursor) return { done: false, params: { ...p, ...result, cursor: step.cursor }, result };
	// The channel's Bunny collections (a soft-deleted channel kept them; lib/channelCollection.ts)
	const purgedChannel = await repo(env.channels).getObject(id);
	if (purgedChannel) await removeCollectionsFor(env as never, id, purgedChannel);
	// Its social auto-post connections and webhooks (wiki AUN-SOCIAL); a failure retries this step
	await disconnectChannel(env as never, id, 'system');
	// Last: the record itself (the deletion row and the admin audit log keep the history)
	if (!(await unlessUnderCase(env.SEARCH_DB as never, job, [{ kind: 'channel', id }], () => env.channels.delete(id)))) return underCase(job);
	await send(env, MessageType.ChannelDelete, { channelId: id, userId, reason: 'admin' });
	return { done: true, result };
}

// ---------------------------------------------------------------------------
// Videos
// ---------------------------------------------------------------------------

export async function videoDetail(env: AdminServiceEnv, id: string): Promise<AdminVideoDetail> {
	const video = await repo(env.videos).getObject(id);
	if (!video || id.includes(':')) throw new AdminError(404, 'video_not_found');
	const [channel, ownerProfile] = await Promise.all([
		video.channelId ? repo(env.channels).getObject(video.channelId) : Promise.resolve(null),
		// The owner's name for the Details card (#2563): a missing profile only loses the name
		video.userId ? repo(env.profiles).getObject(video.userId).catch(() => null) : Promise.resolve(null),
	]);
	let processing: AdminVideoDetail['processing'] = null;
	const bunnyId = bunnyRef(video as never);
	const b = bunnyId ? await bunny(env, video) : null;
	if (b && bunnyId) {
		try {
			const model = (await b.client.getVideo(b.libraryId, bunnyId)) as Row;
			const STATUS = ['created', 'uploaded', 'processing', 'transcoding', 'finished', 'error', 'upload_failed', 'jit_segmenting', 'jit_playlists_created'];
			processing = {
				status: STATUS[Number(model.status)] ?? String(model.status ?? 'unknown'),
				encodeProgress: typeof model.encodeProgress === 'number' ? model.encodeProgress : null,
				resolutions: typeof model.availableResolutions === 'string' ? model.availableResolutions.split(',').filter(Boolean) : [],
			};
		} catch (error) {
			logger.debug('[Admin] Bunny status unavailable', { id, error: error instanceof Error ? error.message : String(error) });
		}
	}
	let media: Awaited<ReturnType<typeof adminVideoMedia>> | null = null;
	try {
		media = await adminVideoMedia(env as { global_settings?: R2Bucket }, { ...video, id });
	} catch (error) {
		logger.warn('[Admin] Could not read the video providers view', { id, error: error instanceof Error ? error.message : String(error) });
	}
	// What the watch page would play: the stored playUrl is Bunny's only, so a video whose one copy is on R2 has none
	const play: { playUrl?: string; sources?: PlaybackSourceView[] } = await withPlayback(env as never, { ...video, id } as never, { playUrl: video.playUrl as string | undefined }, 'admin');
	const countComments = (list: unknown): number =>
		Array.isArray(list) ? list.reduce((n: number, c: Row) => n + (c?.isDeleted ? 0 : 1) + countComments(c?.replies), 0) : 0;
	const titleLocalized = cleanLocalizedText(video.titleLocalized);
	const descriptionLocalized = cleanLocalizedText(video.descriptionLocalized);
	return {
		id,
		title: video.title ?? '',
		...(titleLocalized ? { titleLocalized } : {}),
		description: video.description ?? '',
		...(descriptionLocalized ? { descriptionLocalized } : {}),
		channelId: video.channelId ?? null,
		channelName: channel?.name ?? null,
		ownerId: video.userId ?? null,
		// The display-name rule: name, else first + last, else the account's email; never the id
		ownerName: resolveDisplayName(ownerProfile as NameFields | null) || ((ownerProfile?.email as string | undefined) ?? null),
		status: video.uploadStatus ?? null,
		isPublic: video.isPublic !== false,
		isHidden: video.isHidden === true,
		isDeleted: video.isDeleted === true,
		views: Number(video.views) || 0,
		duration: typeof video.duration === 'number' ? video.duration : null,
		thumbnailUrl: video.thumbnailUrl ?? null,
		createdAt: video.dateCreated ?? null,
		updatedAt: video.dateModified ?? null,
		playUrl: play.playUrl ?? null,
		sources: play.sources ?? [],
		videoUrl: video.videoUrl ?? null,
		availableResolutions: Array.isArray(video.availableResolutions) ? video.availableResolutions : [],
		width: video.width ?? null,
		height: video.height ?? null,
		fileSize: video.fileSize ?? null,
		category: video.category ?? null,
		language: video.language ?? null,
		tags: Array.isArray(video.tags) ? video.tags : [],
		commentCount: countComments(video.comments),
		likeCount: Array.isArray(video.likes) ? video.likes.length : 0,
		suspensionHolds: Array.isArray(video.suspensionHolds) ? video.suspensionHolds : [],
		moderationAction: video.moderationAction ?? null,
		processing,
		bunnyCopy: !!bunnyId,
		processingIssue:
			video.processingIssue && typeof video.processingIssue === 'object' && typeof video.processingIssue.kind === 'string'
				? { kind: video.processingIssue.kind, ...(typeof video.processingIssue.reason === 'string' ? { reason: video.processingIssue.reason.slice(0, 300) } : {}), at: String(video.processingIssue.at ?? '') }
				: null,
		r2: adminR2Detail(video),
		media,
	};
}

export interface VideoEdit {
	title?: string;
	titleLocalized?: Record<string, string | undefined>;
	description?: string;
	descriptionLocalized?: Record<string, string | undefined>;
	isPublic?: boolean;
	thumbnailUrl?: string;
	/** Clean tags (lib/tagInput.ts) */
	tags?: string[];
}

export async function updateVideo(env: AdminServiceEnv, id: string, edit: VideoEdit, placeholder?: { channelId: string | null; expected: string; snapshot?: string }, lease?: DuplicateVideoLease): Promise<Row> {
	if (env.SEARCH_DB && !lease) return withDuplicateVideoLeases(env.SEARCH_DB, [id], (held) => updateVideo(env, id, edit, placeholder, held));
	await lease?.assert();
	checkUserText(VIDEO_TITLE, { plain: edit.title, map: edit.titleLocalized });
	checkUserText(VIDEO_DESCRIPTION, { plain: edit.description, map: edit.descriptionLocalized });
	let before: Row | undefined;
	const saved = await repo(env.videos).updateObject(id, (fresh) => {
		before = { title: fresh.title, titleLocalized: fresh.titleLocalized };
		if (placeholder) {
			if (fresh.isDeleted || (fresh.channelId ?? null) !== placeholder.channelId) throw new AdminError(404, 'video_not_found');
			const changed = placeholder.snapshot === undefined
				? fresh.title !== placeholder.expected
				: placeholderTitleSnapshot(fresh) !== placeholder.snapshot;
			if (changed || !hasOnlyPlaceholderTitles(String(fresh.title ?? ''), fresh.titleLocalized)) {
				throw new AdminError(409, 'title_changed');
			}
		}
		applyUserText(fresh, VIDEO_TITLE, { plain: edit.title, map: edit.titleLocalized });
		applyUserText(fresh, VIDEO_DESCRIPTION, { plain: edit.description, map: edit.descriptionLocalized });
		if (edit.isPublic !== undefined) {
			// Waiting for its premiere (wiki E17): its visibility is the premiere's
			if (fresh.premiereHold && edit.isPublic !== fresh.isPublic) throw new AdminError(409, 'premiere_scheduled');
			fresh.isPublic = edit.isPublic;
		}
		if (edit.tags !== undefined) fresh.tags = edit.tags;
		if (edit.thumbnailUrl !== undefined) {
			fresh.thumbnailUrl = edit.thumbnailUrl;
			fresh.thumbnailType = 'custom';
			delete fresh.thumbnailSizes;
			// A new thumbnail ends any shape flag on the old one
			delete fresh.thumbnailCheck;
		}
		fresh.dateModified = now();
	});
	if (!saved) throw new AdminError(404, 'video_not_found');
	settleTitleReview(env, undefined, id, before, saved);
	await send(env, MessageType.VideoEdit, { videoId: id, userId: saved.userId, channelId: saved.channelId });
	return saved;
}

/** Checks the move now and queues it (video.move). */
export async function moveVideo(env: AdminServiceEnv, id: string, channelId: string, actorId: string): Promise<{ job: AdminJob }> {
	const [video, target] = await Promise.all([repo(env.videos).getObject(id), repo(env.channels).getObject(channelId)]);
	if (!video || id.includes(':') || video.isDeleted) throw new AdminError(404, 'video_not_found');
	if (!target || target.isDeleted) throw new AdminError(404, 'channel_not_found');
	return { job: await createJob(env, { kind: 'video.move', targetKind: 'video', targetId: id, actorId, params: { channelId, fromChannelId: video.channelId ?? null } }) };
}

/** Job video.move: into the channel (and to its owner); suspension holds follow the channel. Idempotent. */
async function runMove(env: AdminServiceEnv, job: AdminJob, lease?: DuplicateVideoLease): Promise<JobOutcome> {
	if (!lease && env.SEARCH_DB) {
		try {
			return await withDuplicateVideoLeases(env.SEARCH_DB, [job.targetId], (held) => runMove(env, job, held));
		} catch (error) {
			if (error instanceof DuplicateVideoBusy) return { later: 3 };
			throw error;
		}
	}
	await lease?.assert();
	const id = job.targetId;
	const channelId = job.params.channelId as string;
	const target = await repo(env.channels).getObject(channelId);
	if (!target || target.isDeleted) throw new AdminError(404, 'channel_not_found');
	const saved = await repo(env.videos).updateObject(id, (fresh) => {
		if (fresh.channelId === channelId) return false;
		if (fresh.channelId) liftSuspensionHold(fresh as SuspendableRecord, channelHold(fresh.channelId));
		if (fresh.userId && fresh.userId !== target.userId) liftSuspensionHold(fresh as SuspendableRecord, userHold(fresh.userId));
		fresh.channelId = channelId;
		if (fresh.userId !== target.userId) keepImporter(fresh, fresh.userId);
		fresh.userId = target.userId;
		if (target.isSuspended) applySuspensionHold(fresh as SuspendableRecord, channelHold(channelId));
		if (isHeldBy(target as SuspendableRecord, userHold(target.userId))) applySuspensionHold(fresh as SuspendableRecord, userHold(target.userId));
		fresh.dateModified = now();
		return true;
	});
	if (!saved) return { done: true, result: { skipped: 'video_not_found' } };
	if (saved.channelId !== channelId) throw new Error('The video did not move');
	await send(env, MessageType.VideoEdit, { videoId: id, userId: saved.userId, channelId });
	return { done: true, result: { channelId, ownerId: saved.userId ?? null } };
}

export const ADMIN_UNPUBLISH_HOLD = 'admin:unpublished';

/** Unpublish hides the video for everyone (the owner cannot undo it); republish lifts it. */
export async function setVideoPublished(env: AdminServiceEnv, id: string, published: boolean, actorId: string, lease?: DuplicateVideoLease): Promise<Row> {
	if (env.SEARCH_DB && !lease) return withDuplicateVideoLeases(env.SEARCH_DB, [id], (held) => setVideoPublished(env, id, published, actorId, held));
	await lease?.assert();
	let takenDown = false;
	const saved = await repo(env.videos).updateObject(id, (fresh) => {
		const before = { ...fresh };
		const changed = published
			? liftSuspensionHold(fresh as SuspendableRecord, ADMIN_UNPUBLISH_HOLD)
			: applySuspensionHold(fresh as SuspendableRecord, ADMIN_UNPUBLISH_HOLD);
		takenDown = changed && !published && before.isHidden !== true;
		if (changed) fresh.dateModified = now();
		// Republished and visible again: a video never published before is published now (lib/published.ts)
		if (changed && published) markPublished(before as PublishableState, fresh as PublishableState, now());
		return changed;
	});
	if (!saved) throw new AdminError(404, 'video_not_found');
	await send(env, MessageType.VideoEdit, { videoId: id, userId: saved.userId, channelId: saved.channelId, action: published ? 'republished' : 'unpublished' });
	if (takenDown) await tellCollaborators(env as never, 'video', id, 'taken_down', actorId);
	return saved;
}

/** Asks Bunny Stream to encode the video again from its original upload. */
export async function reprocessVideo(env: AdminServiceEnv, id: string): Promise<Row> {
	const video = await repo(env.videos).getObject(id);
	if (!video) throw new AdminError(404, 'video_not_found');
	// Bunny's copy is encoded again; an R2-only video is transcoded again instead (Delivery "Transcode again")
	const bunnyId = bunnyRef(video as never);
	if (!bunnyId) throw new AdminError(409, 'not_on_bunny');
	const b = await bunny(env, video);
	if (!b) throw new AdminError(409, 'processor_unavailable');
	try {
		await b.client.reencodeVideo(b.libraryId, bunnyId);
	} catch (error) {
		logger.warn('[Admin] Reencode refused', { id, error: error instanceof Error ? error.message : String(error) });
		throw new AdminError(409, 'reprocess_refused', error instanceof Error ? error.message : String(error));
	}
	const saved = await repo(env.videos).updateObject(id, (fresh) => {
		fresh.uploadStatus = 'processing';
		fresh.dateModified = now();
	});
	return saved ?? video;
}

/**
 * Soft-deletes a video (restorable for 30 days; lib/admin/deletions.ts): marked
 * deleted and held hidden at once, so every public read, list, feed and index
 * drops it. Its media and records stay until the cleanup purges it.
 */
export async function deleteVideo(env: AdminServiceEnv, id: string, actorId: string, reason?: string, lease?: DuplicateVideoLease): Promise<{ deletion: AdminDeletion }> {
	if (id.includes(':')) throw new AdminError(404, 'video_not_found');
	if (!lease && env.SEARCH_DB) return withDuplicateVideoLeases(env.SEARCH_DB, [id], (held) => deleteVideo(env, id, actorId, reason, held));
	await lease?.assert();
	const at = now();
	const mark: AdminDeletionMark = { at, by: actorId, ...(cleanReason(reason) ? { reason: cleanReason(reason) } : {}) };
	let wasHidden = false;
	const saved = await repo(env.videos).updateObject(id, (fresh) => {
		if (fresh.isDeleted === true) return false;
		wasHidden = fresh.isHidden === true;
		fresh.isDeleted = true;
		fresh.deletedAt = at;
		fresh.adminDeletion = mark;
		applySuspensionHold(fresh as SuspendableRecord, ADMIN_DELETED_HOLD);
		fresh.dateModified = at;
		return true;
	});
	if (!saved || (saved.adminDeletion as AdminDeletionMark | undefined)?.at !== at) throw new AdminError(404, 'video_not_found');
	const deletion = await recordDeletion(env.SEARCH_DB!, {
		kind: 'video',
		id,
		title: saved.title ?? id,
		ownerId: saved.userId ?? null,
		channelId: saved.channelId ?? null,
		deletedBy: actorId,
		reason: mark.reason,
		deletedAt: at,
	});
	// Its notifications leave the lists at once and come back on restore (#702)
	await hideNotificationsOf(env, [id], true);
	await send(env, MessageType.VideoEdit, { videoId: id, userId: saved.userId, channelId: saved.channelId, action: 'deleted' });
	// The channels credited on it (AUN-958, R24); not again when it was hidden before
	if (!wasHidden) await tellCollaborators(env as never, 'video', id, 'taken_down', actorId);
	return { deletion };
}

/** The hold a soft-deleted video, playlist or profile carries on itself (lifted on restore). */
const ADMIN_DELETED_HOLD = 'admin:deleted';

export async function restoreVideo(env: AdminServiceEnv, id: string, lease?: DuplicateVideoLease): Promise<Row> {
	if (!lease && env.SEARCH_DB) {
		const row = await readRemoval(env as never, id);
		const ids = row ? [id, row.keeper_id] : [id];
		return withDuplicateVideoLeases(env.SEARCH_DB, ids, async (held) => {
			const restored = await restoreVideo(env, id, held);
			if (row) await finishDuplicateRestore(env as never, id);
			return restored;
		});
	}
	await lease?.assert();
	await restorable(env, 'video', id);
	const saved = await repo(env.videos).updateObject(id, (fresh) => {
		// An admin restores admin deletes and creator deletes (lib/videoTrash.ts) alike
		if (!fresh.adminDeletion && !fresh.ownerDeletion) return false;
		const before = { ...fresh };
		fresh.isDeleted = false;
		delete fresh.deletedAt;
		delete fresh.deletedBy;
		delete fresh.adminDeletion;
		delete fresh.ownerDeletion;
		liftSuspensionHold(fresh as SuspendableRecord, ADMIN_DELETED_HOLD);
		liftSuspensionHold(fresh as SuspendableRecord, OWNER_DELETED_HOLD);
		fresh.dateModified = now();
		// Restored and visible: a video never published before is published now (lib/published.ts)
		markPublished(before as PublishableState, fresh as PublishableState, now());
		return true;
	});
	if (!saved) throw new AdminError(404, 'video_not_found');
	await removeDeletion(env.SEARCH_DB!, 'video', id);
	await hideNotificationsOf(env, [id], false);
	await send(env, MessageType.VideoEdit, { videoId: id, userId: saved.userId, channelId: saved.channelId, action: 'restored' });
	return saved;
}

/** A purge waits while a takedown case of its target is open: the case keeps its evidence, then deletes the media itself. */
const CASE_WAIT_SECONDS = 3600;
const underCase = (job: AdminJob): JobOutcome => ({ done: false, params: job.params, delaySeconds: CASE_WAIT_SECONDS, note: 'a takedown case is open' });

/** Job video.purge (started only by the cleanup). Idempotent: an erased video is simply gone; a restored one is skipped. */
async function runVideoPurge(env: AdminServiceEnv, job: AdminJob, lease?: DuplicateVideoLease): Promise<JobOutcome> {
	if (!lease && env.SEARCH_DB) {
		try {
			return await withDuplicateVideoLeases(env.SEARCH_DB, [job.targetId], (held) => runVideoPurge(env, job, held));
		} catch (error) {
			if (error instanceof DuplicateVideoBusy) return { later: 3 };
			throw error;
		}
	}
	await lease?.assert();
	const video = await repo(env.videos).getObject(job.targetId);
	if (video && video.isDeleted !== true) return { done: true, result: { skipped: 'video_not_deleted' } };
	// What a takedown left (purgeVideoForCsam): the media is gone already, only the references remain
	if (job.params.referencesOnly === true) {
		await dropVideoReferences(env as never, job.targetId, (job.params.channelId as string | null) ?? null);
		return { done: true };
	}
	const purged = await unlessUnderCase(env.SEARCH_DB as never, job, [{ kind: 'video', id: job.targetId }], () => purgeVideo(env, job.targetId, { userId: job.params.userId, channelId: job.params.channelId }, undefined, { strict: true }));
	if (purged) {
		await finalizeDuplicatePurge(env as never, job.targetId, job.params.duplicateAliasAfterRetention === true);
	}
	return purged ? { done: true } : underCase(job);
}

// ---------------------------------------------------------------------------
// Comments, playlists, community posts
// ---------------------------------------------------------------------------

/** Soft-deletes a video comment (or reply): hidden at once (isDeleted), removed by the cleanup. */
export async function deleteComment(env: AdminServiceEnv, videoId: string, commentId: string, actorId = 'admin', reason?: string): Promise<{ deletion: AdminDeletion }> {
	let found: StoredComment | null = null;
	const at = now();
	const mark: AdminDeletionMark = { at, by: actorId, ...(cleanReason(reason) ? { reason: cleanReason(reason) } : {}) };
	const saved = await repo(env.videos).updateObject(videoId, (fresh) => {
		const target = findStoredComment(fresh.comments as StoredComment[], commentId);
		found = target && target.comment.isDeleted !== true ? target.comment : null;
		if (!found) return false;
		found.isDeleted = true;
		(found as StoredComment & { adminDeletion?: AdminDeletionMark }).adminDeletion = mark;
		return true;
	});
	if (!saved) throw new AdminError(404, 'video_not_found');
	const comment = found as StoredComment | null;
	if (!comment) throw new AdminError(404, 'comment_not_found');
	const deletion = await recordDeletion(env.SEARCH_DB!, {
		kind: 'comment',
		id: commentId,
		parentId: videoId,
		title: comment.text ?? '',
		ownerId: comment.userId ?? null,
		channelId: comment.channelId ?? null,
		deletedBy: actorId,
		reason: mark.reason,
		deletedAt: at,
	});
	await send(env, MessageType.CommentDelete, { commentId, videoId, userId: actorId, reason: 'admin' });
	return { deletion };
}

export async function restoreComment(env: AdminServiceEnv, commentId: string): Promise<void> {
	const deletion = await restorable(env, 'comment', commentId);
	const videoId = deletion.parentId!;
	let restored = false;
	await repo(env.videos).updateObject(videoId, (fresh) => {
		const target = findStoredComment(fresh.comments as StoredComment[], commentId);
		const comment = target?.comment as (StoredComment & { adminDeletion?: AdminDeletionMark }) | undefined;
		restored = !!comment?.adminDeletion;
		if (!comment || !restored) return false;
		comment.isDeleted = false;
		delete comment.adminDeletion;
		return true;
	});
	if (!restored) throw new AdminError(404, 'comment_not_found');
	await removeDeletion(env.SEARCH_DB!, 'comment', commentId);
}

export interface CursorPage<T> {
	items: T[];
	nextCursor: string | null;
}

/** Scans a bucket page by page until `want` matches or `maxScan` objects (playlists, posts have no admin index). */
async function scanMatching(
	bucket: R2Bucket,
	opts: { prefix?: string; cursor?: string | null; want: number; maxScan?: number; keyFilter: (key: string) => boolean; match: (value: Row) => boolean },
): Promise<{ values: Array<{ key: string; value: Row }>; nextCursor: string | null }> {
	const values: Array<{ key: string; value: Row }> = [];
	let cursor = opts.cursor ?? undefined;
	let scanned = 0;
	const maxScan = opts.maxScan ?? 1000;
	do {
		const page = await bucket.list({ prefix: opts.prefix, limit: 100, cursor });
		const keys = page.objects.map((o) => o.key).filter(opts.keyFilter);
		scanned += page.objects.length;
		const objects = await readMany(bucket, keys);
		for (const key of keys) {
			const value = objects.get(key);
			if (value && opts.match(value)) values.push({ key, value });
		}
		cursor = page.truncated ? (page as { cursor?: string }).cursor : undefined;
	} while (cursor && values.length < opts.want && scanned < maxScan);
	return { values, nextCursor: cursor ?? null };
}

const includesText = (q: string | undefined, ...fields: unknown[]) => {
	if (!q?.trim()) return true;
	const needle = q.trim().toLowerCase();
	return fields.some((f) => typeof f === 'string' && f.toLowerCase().includes(needle));
};

/** The string values of a per-language map (titleLocalized and the like). */
const localizedValues = (map: unknown): string[] =>
	map && typeof map === 'object' ? Object.values(map as Record<string, unknown>).filter((v): v is string => typeof v === 'string' && v.trim() !== '') : [];

export async function listPlaylists(env: AdminServiceEnv, query: { q?: string; channelId?: string; ownerId?: string; cursor?: string | null; pageSize?: number }) {
	const { values, nextCursor } = await scanMatching(env.playlists, {
		cursor: query.cursor,
		want: query.pageSize ?? 20,
		keyFilter: (k) => !k.includes('/') && !k.includes(':'),
		match: (p) =>
			p.isDeleted !== true &&
			// A channel's playlists never include a user's Watch later
			(!query.channelId || (p.channelId === query.channelId && !isSystemPlaylist(p as never))) &&
			(!query.ownerId || p.userId === query.ownerId) &&
			includesText(query.q, p.title, p.description, p.id, ...localizedValues(p.titleLocalized), ...localizedValues(p.descriptionLocalized)),
	});
	return {
		items: values.map(({ key, value: p }) => ({
			id: (p.id as string) || key,
			title: p.title ?? '',
			...(localizedValues(p.titleLocalized).length ? { titleLocalized: p.titleLocalized as Record<string, string> } : {}),
			// '' is a personal playlist (made without a channel)
			channelId: (p.channelId as string) || null,
			ownerId: p.userId ?? null,
			isPublic: p.isPublic !== false,
			...(p.isPublic === false && p.isUnlisted === true ? { isUnlisted: true } : {}),
			videoCount: Array.isArray(p.videos) ? p.videos.length : 0,
			createdAt: p.dateCreated ?? null,
		})),
		nextCursor,
	};
}

/** Soft-deletes a playlist: hidden at once and off its channel's list; removed by the cleanup. */
export async function deletePlaylist(env: AdminServiceEnv, id: string, actorId = 'admin', reason?: string): Promise<{ deletion: AdminDeletion }> {
	const at = now();
	const mark: AdminDeletionMark = { at, by: actorId, ...(cleanReason(reason) ? { reason: cleanReason(reason) } : {}) };
	const saved = id.includes('/') || id.includes(':') ? null : await repo(env.playlists).updateObject(id, (fresh) => {
		if (fresh.isDeleted === true) return false;
		fresh.isDeleted = true;
		fresh.deletedAt = at;
		fresh.adminDeletion = mark;
		applySuspensionHold(fresh as SuspendableRecord, ADMIN_DELETED_HOLD);
		fresh.dateModified = at;
		return true;
	});
	if (!saved || (saved.adminDeletion as AdminDeletionMark | undefined)?.at !== at) throw new AdminError(404, 'playlist_not_found');
	const deletion = await recordDeletion(env.SEARCH_DB!, {
		kind: 'playlist',
		id,
		title: saved.title ?? id,
		ownerId: saved.userId ?? null,
		channelId: saved.channelId ?? null,
		deletedBy: actorId,
		reason: mark.reason,
		deletedAt: at,
	});
	if (saved.channelId) {
		await repo(env.channels)
			.updateObject(saved.channelId, (ch) => {
				if (!Array.isArray(ch.playlists) || !ch.playlists.includes(id)) return false;
				ch.playlists = ch.playlists.filter((p: string) => p !== id);
				return true;
			})
			.catch(() => null);
	}
	await send(env, MessageType.PlaylistEdit, { playlistId: id, userId: saved.userId, channelId: saved.channelId, action: 'deleted' });
	return { deletion };
}

export async function restorePlaylist(env: AdminServiceEnv, id: string): Promise<void> {
	await restorable(env, 'playlist', id);
	const saved = await repo(env.playlists).updateObject(id, (fresh) => {
		// An admin restores admin deletes and creator deletes (lib/videoTrash.ts) alike
		if (!fresh.adminDeletion && !fresh.ownerDeletion) return false;
		fresh.isDeleted = false;
		delete fresh.deletedAt;
		delete fresh.deletedBy;
		delete fresh.adminDeletion;
		delete fresh.ownerDeletion;
		liftSuspensionHold(fresh as SuspendableRecord, ADMIN_DELETED_HOLD);
		liftSuspensionHold(fresh as SuspendableRecord, OWNER_DELETED_HOLD);
		fresh.dateModified = now();
		return true;
	});
	if (!saved) throw new AdminError(404, 'playlist_not_found');
	await removeDeletion(env.SEARCH_DB!, 'playlist', id);
	if (saved.channelId) {
		await repo(env.channels)
			.updateObject(saved.channelId, (ch) => {
				const list: string[] = Array.isArray(ch.playlists) ? ch.playlists : [];
				if (list.includes(id)) return false;
				ch.playlists = [...list, id];
				return true;
			})
			.catch(() => null);
	}
	await send(env, MessageType.PlaylistEdit, { playlistId: id, userId: saved.userId, channelId: saved.channelId, action: 'restored' });
}

const POST_KEY = /^posts\/([^/]+)\/([^/]+)\.json$/;

export async function listPosts(env: AdminServiceEnv, query: { q?: string; channelId?: string; ownerId?: string; cursor?: string | null; pageSize?: number }) {
	// The admin posts index (lib/admin/postIndex.ts) once the admin job has filled it; the R2 scan below until then
	if (await isAdminIndexComplete(env.SEARCH_DB as never, 'posts')) {
		return adminPostsPage(env.SEARCH_DB as never, query);
	}
	const { values, nextCursor } = await scanMatching(env.community_posts, {
		prefix: query.channelId ? `posts/${query.channelId}/` : 'posts/',
		cursor: query.cursor,
		want: query.pageSize ?? 20,
		keyFilter: (k) => {
			const m = POST_KEY.exec(k);
			return !!m && m[2] !== 'index';
		},
		match: (p) => p.status !== 'deleted' && p.isDeleted !== true && (!query.ownerId || p.userId === query.ownerId) && includesText(query.q, p.content, p.id),
	});
	return {
		items: values.map(({ key, value: p }) => ({
			id: (p.id as string) || POST_KEY.exec(key)![2],
			channelId: (p.channelId as string) || POST_KEY.exec(key)![1],
			ownerId: p.userId ?? null,
			type: p.type ?? null,
			text: typeof p.content === 'string' ? shownPostText(p.content) : '',
			likes: Number(p.likes) || 0,
			comments: Number(p.comments) || 0,
			createdAt: p.createdAt ?? null,
		})),
		nextCursor,
	};
}

type PostIndex = { postIds: string[]; lastUpdated: string };
const postKey = (channelId: string, postId: string) => `posts/${channelId}/${postId}.json`;
const postIndexKey = (channelId: string) => `posts/${channelId}/index.json`;

/** Soft-deletes a community post: status 'deleted' (hidden) and off its channel's index; removed by the cleanup. */
export async function deletePost(env: AdminServiceEnv, channelId: string, postId: string, actorId = 'admin', reason?: string): Promise<{ deletion: AdminDeletion }> {
	const at = now();
	const mark: AdminDeletionMark & { previousStatus?: string } = { at, by: actorId, ...(cleanReason(reason) ? { reason: cleanReason(reason) } : {}) };
	let wasDeleted = false;
	const saved = await repo(env.community_posts).updateObject(postKey(channelId, postId), (post) => {
		wasDeleted = post.status === 'deleted';
		if (wasDeleted) return false;
		post.adminDeletion = { ...mark, previousStatus: post.status ?? 'published' };
		post.status = 'deleted';
		post.updatedAt = at;
		return true;
	});
	if (!saved || wasDeleted) throw new AdminError(404, 'post_not_found');
	const deletion = await recordDeletion(env.SEARCH_DB!, {
		kind: 'post',
		id: postId,
		parentId: channelId,
		title: typeof saved.content === 'string' ? shownPostText(saved.content) : '',
		ownerId: saved.userId ?? null,
		channelId,
		deletedBy: actorId,
		reason: mark.reason,
		deletedAt: at,
	});
	await repo<PostIndex>(env.community_posts)
		.updateObject(postIndexKey(channelId), (index) => {
			if (!Array.isArray(index.postIds) || !index.postIds.includes(postId)) return false;
			index.postIds = index.postIds.filter((id) => id !== postId);
			index.lastUpdated = now();
			return true;
		})
		.catch(() => null);
	await send(env, MessageType.CommunityPostDeleted, { postId, channelId, actor: { userId: 'admin' }, reason: 'admin' });
	return { deletion };
}

/** Where a post goes back in its channel's index (newest first), found by binary search on creation dates. */
async function postIndexPosition(env: AdminServiceEnv, channelId: string, postIds: string[], createdAt: number): Promise<number> {
	const createdOf = async (id: string) => {
		const post = await repo(env.community_posts).getObject(postKey(channelId, id)).catch(() => null);
		const at = Date.parse(post?.createdAt ?? '');
		return Number.isFinite(at) ? at : 0;
	};
	let lo = 0;
	let hi = postIds.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if ((await createdOf(postIds[mid])) > createdAt) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

/**
 * Restores a soft-deleted post (restorable for 30 days). An admin restores admin deletes and the owner's
 * own deletes alike; `owner` (the channel's own Undo, Story 29.4) restores only the owner's own delete of
 * a post on that channel. Its comments are indexed again (their rows were dropped with the post).
 */
export async function restorePost(env: AdminServiceEnv, postId: string, owner?: { channelId: string }): Promise<void> {
	const deletion = await restorable(env, 'post', postId);
	const channelId = deletion.parentId!;
	if (owner && owner.channelId !== channelId) throw new AdminError(404, 'deletion_not_found');
	let byAdmin = false;
	let takenDown = false;
	const saved = await repo(env.community_posts).updateObject(postKey(channelId, postId), (post) => {
		// A CSAM takedown (lib/csam/contain.ts) keeps any earlier delete mark beside its own; no restore
		// ever undoes it, by the owner or an admin (it ends only in the containment's purge)
		if (post.csamTakedown) {
			takenDown = true;
			return false;
		}
		if (owner && post.adminDeletion) {
			byAdmin = true;
			return false;
		}
		const mark = (post.adminDeletion ?? post.ownerDeletion) as (AdminDeletionMark & { previousStatus?: string }) | undefined;
		if (!mark || post.status !== 'deleted') return false;
		post.status = mark.previousStatus ?? 'published';
		delete post.adminDeletion;
		delete post.ownerDeletion;
		post.updatedAt = now();
		return true;
	});
	// The owner hears only that an admin removed it; an admin learns why it can't come back
	if (takenDown) throw owner ? new AdminError(403, 'deleted_by_admin', 'An admin removed this post') : new AdminError(409, 'csam_takedown', 'This post was taken down and cannot be restored');
	if (byAdmin) throw new AdminError(403, 'deleted_by_admin', 'An admin removed this post');
	if (!saved || saved.status === 'deleted') throw new AdminError(404, 'post_not_found');
	await removeDeletion(env.SEARCH_DB!, 'post', postId);
	await reindexPostComments(env.SEARCH_DB as never, env.community_posts, postId, channelId).catch((error) =>
		// The post is back; a Studio visit rebuilds a stale index, so a failure here is only logged
		logger.warn('[Admin] Could not index the restored post comments', { postId, channelId, error: error instanceof Error ? error.message : String(error) }),
	);
	const createdAt = Date.parse(saved.createdAt ?? '') || 0;
	const current = (await repo<PostIndex>(env.community_posts).getObject(postIndexKey(channelId)).catch(() => null))?.postIds ?? [];
	const position = await postIndexPosition(env, channelId, current.filter((id) => id !== postId), createdAt);
	await repo<PostIndex>(env.community_posts)
		.updateObject(
			postIndexKey(channelId),
			(index) => {
				const ids = Array.isArray(index.postIds) ? index.postIds : [];
				if (ids.includes(postId)) return false;
				index.postIds = [...ids.slice(0, position), postId, ...ids.slice(position)];
				index.lastUpdated = now();
				return true;
			},
			{ initial: () => ({ postIds: [], lastUpdated: now() }) },
		)
		.catch((error) => logger.warn('[Admin] Could not put the restored post back in its index', { postId, channelId, error: error instanceof Error ? error.message : String(error) }));
}

// ---------------------------------------------------------------------------
// Users (videos profiles)
// ---------------------------------------------------------------------------

export async function userDetail(env: AdminServiceEnv, userId: string): Promise<AdminUserDetail> {
	const db = env.SEARCH_DB!;
	const [profile, ban] = await Promise.all([repo(env.profiles).getObject(userId), readBan(db, userId)]);
	if (!profile && !ban) throw new AdminError(404, 'user_not_found');
	const channelIds = await indexedIdsOf(env, 'channel', { ownerId: userId });
	const channelRows = channelIds.length
		? await hydrateChannels(
				env,
				(
					await db
						.prepare(
							`SELECT c.*, (SELECT COALESCE(SUM(v.views), 0) FROM content_ownership v WHERE v.kind = 'video' AND v.channel_id = c.id AND v.is_deleted = 0) AS total_views
							 FROM content_ownership c WHERE c.kind = 'channel' AND c.id IN (SELECT value FROM json_each(?)) ORDER BY c.created_at`,
						)
						.bind(JSON.stringify(channelIds))
						.all<Row>()
				).results ?? [],
			)
		: [];
	const [playlists, videos, watchHistory, subscriptions, comments] = await Promise.all([
		countChannelPlaylists(db, channelIds),
		indexedIdsOf(env, 'video', { ownerId: userId }).then((ids) => ids.length),
		countPrefix(env.watch_history, `${userId}:`),
		subscribedChannelIds(env.NOTIFICATIONS_DB, userId, profile?.subscribedTo ?? []).then((ids) => ids.length).catch(() => 0),
		db.prepare('SELECT COUNT(*) AS n FROM admin_comments WHERE user_id = ?').bind(userId).first<{ n: number }>().then((r) => Number(r?.n) || 0),
	]);
	const [creatorTier, account] = await Promise.all([readAssignment(db as unknown as D1Database, userId).catch(() => null), accountEmailForDisplay(env, userId)]);
	const row = toUserRow(userId, profile, !!ban);
	const profileEmail = normalizeEmail(row.email);
	return {
		...row,
		...account,
		...(profileEmail && profileEmail !== account.email ? { profileEmail } : {}),
		creatorTier,
		bio: profile?.bio ?? '',
		timezone: profile?.timezone ?? null,
		updatedAt: profile?.dateModified ?? null,
		ban,
		channels: channelRows,
		counts: {
			videos,
			playlists,
			watchHistory,
			subscriptions,
			comments,
		},
	};
}

export interface UserEdit {
	displayName?: string;
	userName?: string;
	bio?: string;
}

export async function updateUser(env: AdminServiceEnv, userId: string, edit: UserEdit): Promise<Row> {
	let previousName = '';
	const saved = await repo(env.profiles).updateObject(userId, (fresh) => {
		previousName = userCollectionName(fresh as never, userId);
		if (edit.displayName !== undefined) {
			fresh.displayName = edit.displayName;
			delete fresh.displayNameLocalized;
		}
		if (edit.userName !== undefined) fresh.userName = edit.userName;
		if (edit.bio !== undefined) {
			fresh.bio = edit.bio;
			delete fresh.bioLocalized;
		}
		fresh.dateModified = now();
	});
	if (!saved) throw new AdminError(404, 'user_not_found');
	// The user's Bunny collections follow the name (lib/channelCollection.ts)
	if (userCollectionName(saved as never, userId) !== previousName) await renameCollectionsForUser(env as never, userId, saved as never);
	await send(env, MessageType.ProfileUpdate, { userId });
	return saved;
}

/** Bans a usr_ id on videos (enforced at once); a job hides their channels and videos. Auth is not involved. */
export async function banUser(env: AdminServiceEnv, userId: string, actorId: string, reason?: string): Promise<{ ban: VideosBan; job: AdminJob }> {
	const ban: VideosBan = { userId, reason: reason?.trim() || null, bannedBy: actorId, bannedAt: now() };
	await writeBan(env.SEARCH_DB!, ban);
	// Open sockets leave the live chats they may no longer read (wiki E17 §5.3)
	await accessChangedFor(env as never, userId);
	return { ban, job: await createJob(env, { kind: 'user.sync-holds', targetKind: 'user', targetId: userId, actorId }) };
}

export async function unbanUser(env: AdminServiceEnv, userId: string, actorId: string): Promise<{ job: AdminJob }> {
	const removed = await deleteBan(env.SEARCH_DB!, userId);
	if (!removed) throw new AdminError(404, 'not_banned');
	return { job: await createJob(env, { kind: 'user.sync-holds', targetKind: 'user', targetId: userId, actorId }) };
}

/** Job user.sync-holds: the user's channels, videos and live streams follow their current ban state. */
async function syncUserHolds(env: AdminServiceEnv, job: AdminJob): Promise<JobOutcome> {
	const userId = job.targetId;
	const banned = !!(await readBan(env.SEARCH_DB!, userId));
	const deleted = !!(await pendingDeletion(env.SEARCH_DB!, 'user', userId));
	const hold = userHold(userId);
	const deletedHold = deletedUserHold(userId);
	const follow = (r: Row, h: string, on: boolean) => (on ? applySuspensionHold(r as SuspendableRecord, h) : liftSuspensionHold(r as SuspendableRecord, h));
	const mutate = (r: Row) => {
		// Both holds are always brought in line (no short-circuit)
		const ban = follow(r, hold, banned);
		const deletion = follow(r, deletedHold, deleted);
		return ban || deletion;
	};
	const channels = await cascade(env.channels, await idsOf(env, 'channel', { ownerId: userId }), mutate);
	const videos = await cascade(env.videos, await idsOf(env, 'video', { ownerId: userId }), mutate);
	const live = await cascadeLiveStreams(env, { ownerId: userId }, mutate);
	return finish({ banned, deleted, channels: channels.changed, videos: videos.changed, liveStreams: live.changed }, channels.failed + videos.failed + live.failed);
}

/**
 * Soft-deletes a user's videos data (restorable for 30 days;
 * lib/admin/deletions.ts): their profile stops being shown and a job hides
 * their channels, videos and live streams. When the cleanup purges it, the
 * privacy-erase path (user.delete-data) erases the profile, channels, videos
 * and their media, playlists, history, comments, likes and subscriptions. A
 * ban, if any, is kept. Auth is not involved: their account and sign-in keep
 * working, and after the purge signing in to videos starts a new, empty
 * profile (unless banned).
 */
export async function deleteUserData(env: AdminServiceEnv, userId: string, actorId: string, reason?: string): Promise<{ deletion: AdminDeletion; job: AdminJob }> {
	if (await pendingDeletion(env.SEARCH_DB!, 'user', userId)) throw new AdminError(409, 'already_deleted');
	const at = now();
	const mark: AdminDeletionMark = { at, by: actorId, ...(cleanReason(reason) ? { reason: cleanReason(reason) } : {}) };
	const profile = await repo(env.profiles).updateObject(userId, (fresh) => {
		fresh.adminDeletion = mark;
		fresh.dateModified = at;
	});
	const deletion = await recordDeletion(env.SEARCH_DB!, {
		kind: 'user',
		id: userId,
		title: resolveDisplayName(profile as NameFields | null) || userId,
		ownerId: userId,
		deletedBy: actorId,
		reason: mark.reason,
		deletedAt: at,
	});
	// Writes are refused from now on (middleware/videos-pending-deletion.ts)
	forgetPendingUserDeletion(userId);
	await send(env, MessageType.ProfileUpdate, { userId, action: 'deleted' });
	return { deletion, job: await createJob(env, { kind: 'user.sync-holds', targetKind: 'user', targetId: userId, actorId }) };
}

/** What a revoked invite left on the videos side, and whether its erase was handed to the cleanup. */
export interface RevokedInviteErase {
	/** A profile, channel or video was found and its purge started (user.delete-data job) */
	erased: boolean;
	/** The creator tier the invite assigned was removed */
	tierRemoved: boolean;
}

/**
 * The videos-side data of a revoked invite whose auth account auth has purged (#716; admin-api's
 * hourly trash cleanup calls this before it drops the invite's mirror row, never for an accepted
 * invite): the provisioned profile, channels made or moved for the invite (their @handles are
 * freed) and anything else under that user id go through the admin erase path, soft delete and its
 * purge at once (the user.delete-data job: retries, DLQ, Errors page), and the creator tier the
 * invite assigned is removed. Idempotent: a second call finds the deletion already purging.
 */
export async function eraseRevokedInviteUser(env: AdminServiceEnv, userId: string, actorId: string, now = Date.now()): Promise<RevokedInviteErase> {
	const db = env.SEARCH_DB!;
	// An id the tiers table cannot hold has no tier to remove
	const previous = await removeTierOfErasedAccount(db as unknown as D1Database, userId);
	const owns = async (kind: 'channel' | 'video') =>
		!!(await (db as unknown as D1Database).prepare('SELECT 1 FROM content_ownership WHERE kind = ? AND owner_id = ? LIMIT 1').bind(kind, userId).first());
	const pending = await pendingDeletion(db, 'user', userId);
	const found = !!pending || !!(await repo(env.profiles).getObject(userId)) || (await owns('channel')) || (await owns('video'));
	if (!found) return { erased: false, tierRemoved: !!previous };
	if (!pending) {
		try {
			await deleteUserData(env, userId, actorId, 'Revoked invite purged on the auth server');
		} catch (error) {
			// Deleted meanwhile (an admin, a second cleanup run): purge what is pending
			if (!(error instanceof AdminError && error.code === 'already_deleted')) throw error;
		}
	}
	await purgeDeletionNow(env as never, 'user', userId, actorId, (d) => purgeDeletion(env, d), now);
	return { erased: true, tierRemoved: !!previous };
}

export async function restoreUser(env: AdminServiceEnv, userId: string, actorId: string): Promise<{ job: AdminJob }> {
	await restorable(env, 'user', userId);
	await repo(env.profiles).updateObject(userId, (fresh) => {
		if (!fresh.adminDeletion) return false;
		delete fresh.adminDeletion;
		fresh.dateModified = now();
		return true;
	});
	await removeDeletion(env.SEARCH_DB!, 'user', userId);
	await send(env, MessageType.ProfileUpdate, { userId, action: 'restored' });
	return { job: await createJob(env, { kind: 'user.sync-holds', targetKind: 'user', targetId: userId, actorId }) };
}

/** How often a job's erase may start over (an expired or replaced state) before the job fails. */
const MAX_ERASE_RESTARTS = 5;

/** Job user.delete-data: one budgeted erase step; an unfinished erase queues the next step with its resume token. */
async function runUserDelete(env: AdminServiceEnv, job: AdminJob): Promise<JobOutcome> {
	// Started only by the cleanup: a user restored meanwhile is not erased
	if (!(await pendingDeletion(env.SEARCH_DB!, 'user', job.targetId))) return { done: true, result: { skipped: 'user_not_deleted' } };
	const previous = (job.result?.deletedVideos as number | undefined) ?? 0;
	const previousErrors = Array.isArray(job.result?.errors) ? (job.result.errors as string[]) : [];
	const summary = await eraseUserStep(env as AdminServiceEnv & Record<string, unknown>, job.targetId, job.params.resumeToken as string | undefined);
	const errors = [...new Set([...previousErrors, ...(summary.errors ?? [])])];
	const result: Record<string, unknown> = {
		deletedVideos: previous + summary.deletedVideoIds.length,
		...(errors.length ? { errors } : {}),
	};
	if (summary.complete) return { done: true, result };
	// A run that keeps starting over would queue itself forever: stop, the job fails and shows Retry
	const restarts = (Number(job.params.restarts) || 0) + (summary.restarted ? 1 : 0);
	if (restarts > MAX_ERASE_RESTARTS) throw new Error(`The erasure started over ${restarts} times without finishing`);
	return { done: false, params: { resumeToken: summary.resumeToken, ...(restarts ? { restarts } : {}) }, result };
}

/** One step of a run account's cheap erasure (lib/privacy/run-user-erase.ts, #887). */
async function runRunUserErase(env: AdminServiceEnv, job: AdminJob): Promise<JobOutcome> {
	// Queued by the run sweep alone, which runs nowhere else: never an account's erasure anywhere else
	if (!hasRunAccounts(env as never)) throw new Error('Run accounts are erased only where there are any (a test library, not production)');
	if (!(await pendingDeletion(env.SEARCH_DB!, 'user', job.targetId))) return { done: true, result: { skipped: 'user_not_deleted' } };
	const previous = (job.result?.deletedVideos as number | undefined) ?? 0;
	const previousErrors = Array.isArray(job.result?.errors) ? (job.result.errors as string[]) : [];
	// Media goes through a job written down before each record is deleted (lib/privacy/erase-media.ts)
	const budget = new OperationBudget(900);
	const media = eraseMediaHooks(env, budget, { runAccount: true });
	const step = await eraseRunUserData(
		env as never,
		job.targetId,
		budget,
		{
			...media,
			// The user's Bunny collections go with the profile (lib/channelCollection.ts)
			onProfileDeleted: async (id: string, profile: unknown) => {
				await media.onProfileDeleted(id, profile);
				await removeCollectionsFor(env as never, id, profile as never);
			},
			// Each owned channel's collections go with its record (never throws)
			onChannelDeleted: async (id: string, channel: unknown) => {
				await media.onChannelDeleted(id, channel);
				await removeCollectionsFor(env as never, id, channel as never);
				await eraseChannelSocial(env, id);
			},
		},
		Number(job.params.step) || 0,
	);
	// Upload markers and TUS sessions that name the user (#1059), as the full erasure does
	await eraseUploadTraces(env as never, job.targetId, step.deletedVideoIds);
	for (const videoId of step.deletedVideoIds) await send(env, MessageType.VideoDelete, { videoId, userId: job.targetId, reason: 'admin-erasure' });
	const errors = [...new Set([...previousErrors, ...(step.errors ?? [])])];
	const result: Record<string, unknown> = {
		deletedVideos: previous + step.deletedVideoIds.length,
		...(errors.length ? { errors } : {}),
	};
	if (!step.complete) return { done: false, params: { step: step.step }, result };
	// Monthly support stops at the collector before the erasure (wiki AUN-MEMBERS §9.8)
	await stopSupportBeforeErasure(env as never, job.targetId, (mode) => vendorContext(env as never, mode));
	await send(env, MessageType.UserDataErased, { userId: job.targetId });
	return { done: true, result };
}

async function eraseUserStep(env: AdminServiceEnv & Record<string, unknown>, userId: string, resumeToken?: string) {
	const budget = new OperationBudget(900);
	const profile = await env.SEARCH_DB!.prepare("SELECT email FROM content_ownership WHERE kind = 'profile' AND id = ?").bind(userId).first<{ email: string | null }>();
	const media = eraseMediaHooks(env, budget, { runAccount: isRunAccount(env as never, profile?.email) });
	const summary = await eraseUserData(
		env as never,
		userId,
		budget,
		{
			...media,
			// The user's Bunny collections go with the profile (lib/channelCollection.ts)
			onProfileDeleted: async (id: string, profile: unknown) => {
				await media.onProfileDeleted(id, profile);
				await removeCollectionsFor(env as never, id, profile as never);
			},
			// Each owned channel's collections go with its record (never throws)
			onChannelDeleted: async (id: string, channel: unknown) => {
				await media.onChannelDeleted(id, channel);
				await removeCollectionsFor(env as never, id, channel as never);
				await eraseChannelSocial(env, id);
			},
		},
		{ resumeToken, onChannelUnreadable: (channelId) => flagUnreadableChannel(env, undefined, 'erase', channelId) },
	);
	if (env.NOTIFICATIONS_DB) {
		for (const videoId of summary.deletedVideoIds) {
			await env.NOTIFICATIONS_DB.batch([
				env.NOTIFICATIONS_DB.prepare('DELETE FROM notifications WHERE entity_id = ?').bind(videoId),
				env.NOTIFICATIONS_DB.prepare('DELETE FROM liked_videos WHERE video_id = ?').bind(videoId),
			]).catch(() => undefined);
		}
	}
	// Upload markers and TUS sessions that name the user (#1059)
	await eraseUploadTraces(env as never, userId, summary.deletedVideoIds);
	if (summary.complete) {
		// Monthly support stops at the collector before the erasure (wiki AUN-MEMBERS §9.8)
		await stopSupportBeforeErasure(env as never, userId, (mode) => vendorContext(env as never, mode));
		await send(env, MessageType.UserDataErased, { userId });
	}
	for (const videoId of summary.deletedVideoIds) await send(env, MessageType.VideoDelete, { videoId, userId, reason: 'admin-erasure' });
	// No state for the next step: the attempt fails (retried with backoff, then the job shows Retry) instead of queueing itself from the start
	if (summary.unavailable) {
		flagResumeUnavailable(env, undefined, 'erase', summary.unavailable);
		throw summary.unavailable;
	}
	return summary;
}

// ---------------------------------------------------------------------------
// Soft deletes: restore, "Delete permanently now", and the cleanup's purge
// ---------------------------------------------------------------------------

/** Restores a soft-deleted item (admin-api checks content:delete and audits it). */
export async function restoreDeletion(env: AdminServiceEnv, kind: AdminDeletionKind, id: string, actorId: string): Promise<{ restored: true; job?: AdminJob }> {
	switch (kind) {
		case 'channel':
			return { restored: true, ...(await restoreChannel(env, id, actorId)) };
		case 'video':
			await restoreVideo(env, id);
			return { restored: true };
		case 'comment':
			await restoreComment(env, id);
			return { restored: true };
		case 'playlist':
			await restorePlaylist(env, id);
			return { restored: true };
		case 'post':
			await restorePost(env, id);
			return { restored: true };
		case 'user':
			return { restored: true, ...(await restoreUser(env, id, actorId)) };
	}
}

/**
 * "Delete permanently now": queues the item for the next cleanup run, which
 * purges it the same way as one whose 30 days are up. It stays restorable
 * until that run starts the purge. admin-api checks content:purge and audits it.
 */
export async function requestDeletionPurge(env: AdminServiceEnv, kind: AdminDeletionKind, id: string, actorId: string, lease?: DuplicateVideoLease): Promise<AdminDeletion> {
	if (kind === 'video' && env.SEARCH_DB && !lease) {
		return withDuplicateVideoLeases(env.SEARCH_DB, [id], (held) => requestDeletionPurge(env, kind, id, actorId, held));
	}
	await lease?.assert();
	const deletion = await pendingDeletion(env.SEARCH_DB!, kind, id);
	if (!deletion) throw new AdminError(404, 'deletion_not_found');
	if (!deletion.purgeRequestedAt) await requestPurge(env.SEARCH_DB!, kind, id, actorId);
	return (await pendingDeletion(env.SEARCH_DB!, kind, id)) ?? deletion;
}

const CLEANUP_ACTOR = 'system:deletion-cleanup';

/**
 * The one hard-delete path for admin deletes (run by the cleanup only,
 * lib/admin/deletions.ts runDeletionCleanup). Small items are erased here;
 * videos, channels and users through their admin job (R2, Bunny Stream,
 * search and ownership indexes, notifications). Every step is idempotent.
 */
export async function purgeDeletion(env: AdminServiceEnv, d: AdminDeletion): Promise<PurgeOutcome> {
	const actorId = d.purgeRequestedBy ?? CLEANUP_ACTOR;
	switch (d.kind) {
		case 'video': {
			const video = await repo(env.videos).getObject(d.id);
			if (!video) return { state: 'skipped', reason: 'video_gone' };
			if (video.isDeleted !== true) return { state: 'skipped', reason: 'video_not_deleted' };
			const job = await createJob(env, { kind: 'video.purge', targetKind: 'video', targetId: d.id, actorId, params: { userId: video.userId ?? null, channelId: video.channelId ?? null, duplicateAliasAfterRetention: !d.purgeRequestedAt } });
			return { state: 'started', jobId: job.id };
		}
		case 'channel': {
			const channel = await repo(env.channels).getObject(d.id);
			if (!channel) return { state: 'skipped', reason: 'channel_gone' };
			if (channel.isDeleted !== true) return { state: 'skipped', reason: 'channel_not_deleted' };
			const job = await createJob(env, { kind: 'channel.purge', targetKind: 'channel', targetId: d.id, actorId, params: { userId: channel.userId ?? null } });
			return { state: 'started', jobId: job.id };
		}
		case 'user': {
			// E2E run accounts (the sweep's deletions) take the cheap, index-based erasure (#887)
			const kind = d.purgeRequestedBy === RUN_USER_SWEEP_ACTOR ? 'user.erase-run' : 'user.delete-data';
			const job = await createJob(env, { kind, targetKind: 'user', targetId: d.id, actorId });
			return { state: 'started', jobId: job.id };
		}
		case 'comment': {
			let removed = false;
			const video = await repo(env.videos).updateObject(d.parentId!, (fresh) => {
				const target = findStoredComment(fresh.comments as StoredComment[], d.id);
				if (!target || target.comment.isDeleted !== true) return false;
				fresh.comments = removeStoredComment(fresh.comments as StoredComment[], d.id).comments;
				removed = true;
				return true;
			});
			return removed ? { state: 'purged' } : { state: 'skipped', reason: video ? 'comment_gone' : 'video_gone' };
		}
		case 'playlist': {
			const playlist = await repo(env.playlists).getObject(d.id);
			if (!playlist) return { state: 'skipped', reason: 'playlist_gone' };
			if (playlist.isDeleted !== true) return { state: 'skipped', reason: 'playlist_not_deleted' };
			await env.playlists.delete(d.id);
			await send(env, MessageType.PlaylistDelete, { playlistId: d.id, userId: playlist.userId ?? d.ownerId ?? 'unknown', channelId: playlist.channelId, reason: 'admin' });
			return { state: 'purged' };
		}
		case 'post': {
			const key = postKey(d.parentId!, d.id);
			const post = await repo(env.community_posts).getObject(key);
			if (!post) return { state: 'skipped', reason: 'post_gone' };
			if (post.status !== 'deleted') return { state: 'skipped', reason: 'post_not_deleted' };
			const targets: EraseTarget[] = [{ kind: 'channel', id: d.parentId! }, { kind: 'post', id: `${d.parentId}/${d.id}` }];
			const part = `${CLEANUP}${crypto.randomUUID()}`;
			// A takedown case of it comes first: the next run tries again
			if (!(await takePart(env.SEARCH_DB as never, part, part, targets))) throw new Error('a takedown case is open');
			try {
				// Its images go first (#699): a failure leaves the post, so the next cleanup retries
				await erasePostImages(env as never, await withWaitingEdit(env.community_posts as R2Bucket, post, d.parentId!, d.id), d.parentId!);
				await deletePostEdits(env.community_posts as R2Bucket, d.parentId!, d.id);
				await env.community_posts.delete(key);
				await env.community_posts.delete(postLocationKey(d.id));
			} finally {
				await endParts(env.SEARCH_DB as never, part, part, 'none');
				await env.SEARCH_DB!.prepare('DELETE FROM media_erase_targets WHERE job_id = ?').bind(part).run();
			}
			return { state: 'purged' };
		}
	}
}

/** Dry run of "Restore legacy profile fields" (lib/admin/legacy-restore.ts). */
export const legacyRestorePlan = (env: AdminServiceEnv) => planLegacyRestore(env);

/**
 * Queues "Restore legacy profile fields" for the approved items, narrowed to a
 * fresh plan (only fields that are still empty and planned).
 */
export async function startLegacyRestore(env: AdminServiceEnv, requested: ApprovedRestore[], actorId: string, runId?: string): Promise<{ job: AdminJob; approved: ApprovedRestore[] }> {
	const approved = approvedFromPlan(await planLegacyRestore(env), requested);
	if (!approved.length) throw new AdminError(409, 'nothing_to_restore', 'Nothing left to restore: the dry run has changed');
	const job = await createJob(env, { kind: 'profiles.restore-legacy', targetKind: LEGACY_RESTORE_TARGET.kind, targetId: LEGACY_RESTORE_TARGET.id, params: { approved, ...(runId ? { runId } : {}) }, actorId });
	return { job, approved };
}

/** The admin-jobs queue consumer's handlers, one per job kind (lib/admin/jobs.ts). */
/**
 * The restorable purge's videos side (Platform settings → Retention): admin and creator soft deletes past the
 * restore window (lib/admin/deletions.ts runDeletionCleanup: a purge inline or a purge job per row, at most
 * CLEANUP_BATCH a run) and Islamic seasons past theirs. admin-api's purge run starts it (hourly, or a super
 * admin's "Purge now") and shows its counts. Idempotent: each row is purged once, failures are retried next run.
 */
export async function runRetentionPurgeJob(env: AdminServiceEnv, job: AdminJob): Promise<JobOutcome> {
	const result = await purgeDeletedNow(env, `job:${job.id}`, Date.now());
	// Another pass (the safety net, or a job left over) holds the lease: this delivery again in a minute
	return result ? { done: true, result } : { later: 60 };
}

/**
 * One pass of the videos side's restorable purge: admin and creator deletes past the restore window, then
 * Islamic seasons. The window is read fresh first, so a window lengthened a moment ago is never ignored. Holds the
 * deletion lease, so the job and the safety net never purge at once; null when another pass holds it.
 */
async function purgeDeletedNow(env: AdminServiceEnv, holder: string, now: number): Promise<Record<string, number> | null> {
	return withDeletionLease(
		env as never,
		`${holder}:${crypto.randomUUID()}`,
		async (renew) => {
		await loadRetention((env as { global_settings?: RetentionBucket }).global_settings, now, true);
		const run = await runDeletionCleanup(env as never, (deletion) => purgeDeletion(env, deletion), { now, keepGoing: renew });
		const seasons = env.SEARCH_DB ? (await purgeSeasons(env.SEARCH_DB as never, new Date(now).toISOString())).length : 0;
		if (env.SEARCH_DB) {
			const at = new Date(now).toISOString();
			await env.SEARCH_DB.batch([
				env.SEARCH_DB.prepare('DELETE FROM duplicate_requests WHERE expires_at <= ?').bind(at),
				env.SEARCH_DB.prepare('DELETE FROM duplicate_bulk_previews WHERE expires_at <= ?').bind(new Date(now - 30 * 24 * 60 * 60_000).toISOString()),
			]);
		}
		if (seasons) logger.info('[Seasons] Purged', { count: seasons });
		return { ...run, seasons } as unknown as Record<string, number>;
		},
		now,
	);
}

const ACTIVE_JOB = (j: AdminJob) => j.status === 'queued' || j.status === 'running' || j.status === 'retrying';
/** An unfinished job that moved within the stuck window (shared-types RETENTION_PURGE_JOB_STUCK_MS, admin-api's rule). */
const liveJob = (j: AdminJob, now: number) => ACTIVE_JOB(j) && now - Date.parse(j.updatedAt) < RETENTION_PURGE_JOB_STUCK_MS;

/**
 * Starts the videos side of the restorable purge, or returns the one at work (queued, running or retrying, and
 * moved within RETENTION_PURGE_JOB_STUCK_MS). One left unfinished for longer is stuck: it is cancelled (best
 * effort) and never reused. The job's id comes from admin-api's run id, so a start repeated for the same run (a
 * lost answer) is the same job.
 */
export async function startRetentionPurge(env: AdminServiceEnv, actorId: string, runId?: string, now = Date.now()): Promise<{ job: AdminJob; existing: boolean }> {
	const jobs = await listJobs(env as never, { kind: RETENTION_PURGE_JOB, targetKind: RETENTION_PURGE_JOB_TARGET.kind, targetId: RETENTION_PURGE_JOB_TARGET.id, limit: 5 });
	const active = jobs.find((j) => liveJob(j, now));
	if (active) return { job: active, existing: true };
	for (const stuck of jobs.filter(ACTIVE_JOB)) {
		logger.warn('[RetentionPurge] Stuck purge job cancelled', { jobId: stuck.id, status: stuck.status, updatedAt: stuck.updatedAt });
		// Only as listed: a job a delivery or a Retry moved since is not cancelled
		await cancelJob(env as never, stuck.id, undefined, { ifUpdatedAt: stuck.updatedAt }).catch((error: unknown) => logger.warn('[RetentionPurge] Stuck purge job not cancelled', { jobId: stuck.id, error: error instanceof Error ? error.message : String(error) }));
	}
	const id = runId ? retentionPurgeJobId(runId) : undefined;
	if (id) {
		const known = await getJob(env as never, id);
		if (known) return { job: known, existing: true };
	}
	const job = await createJob(env as never, { ...(id ? { id } : {}), kind: RETENTION_PURGE_JOB, targetKind: RETENTION_PURGE_JOB_TARGET.kind, targetId: RETENTION_PURGE_JOB_TARGET.id, actorId });
	return { job, existing: false };
}

/** The safety net runs the purge itself when no pass ran for this long (admin-api's schedule is the usual path). */
export const DELETION_SAFETY_NET_MS = 3 * 3600_000;

/**
 * The hourly safety net (api-videos cron): if no deletion cleanup has run for DELETION_SAFETY_NET_MS and no purge
 * job is at work (one that moved within RETENTION_PURGE_JOB_STUCK_MS), admin-api's schedule is not reaching us, so
 * the videos side purges directly, as before, and says so on the Errors page. Returns whether it ran; it does not
 * when another pass holds the deletion lease.
 */
export async function runDeletionSafetyNet(env: AdminServiceEnv, now = Date.now()): Promise<{ ran: boolean; lastRunAt: string | null }> {
	const last = await lastDeletionCleanup(env as never);
	const lastRunAt = last?.at ?? null;
	if (lastRunAt && now - Date.parse(lastRunAt) < DELETION_SAFETY_NET_MS) return { ran: false, lastRunAt };
	const jobs = await listJobs(env as never, { kind: RETENTION_PURGE_JOB, targetKind: RETENTION_PURGE_JOB_TARGET.kind, targetId: RETENTION_PURGE_JOB_TARGET.id, limit: 5 });
	if (jobs.some((j) => liveJob(j, now))) return { ran: false, lastRunAt };
	return { ran: (await purgeDeletedNow(env, 'safety-net', now)) !== null, lastRunAt };
}

export const ADMIN_JOB_HANDLERS: Record<Exclude<AdminJobKind, 'card.publish'>, JobHandler> = {
	// Channel design publish (wiki AUN-CHANNEL-DESIGN §14): failures get the generic Errors item with Retry
	'duplicates.playlist-remove': (env, job) => runPlaylistDuplicateRemoval(env as never, job),
	'duplicates.remove': (env, job) => runDuplicateRemovalStep(env as never, job),
	'duplicates.bulk-remove': (env, job) => runDuplicateRemovalStep(env as never, job),
	'duplicates.restore': (env, job) => runDuplicateRestoreStep(env as never, job),
	'duplicates.scan': (env, job) => runDuplicateScanStep(env as never, job),
	'playlist-suggest.scan': (env, job) => runPlaylistSuggestScanStep(env as never, job),
	'channel.design-publish': (env, job) => runChannelDesignPublish(env as DesignEnv, job),
	'channel.sync-holds': (env, job) => syncChannelHolds(env as AdminServiceEnv, job),
	'channel.purge': (env, job) => purgeChannel(env as AdminServiceEnv, job),
	'channel.transfer': (env, job) => runTransfer(env as AdminServiceEnv, job),
	'video.move': (env, job) => runMove(env as AdminServiceEnv, job),
	[CAPTION_TITLE_JOB]: (env, job) => runBulkCaptionTitles(env as BulkCaptionTitleEnv, job),
	'video.transcribe-missing': (env, job) => runBulkTranscribe(env as never, job),
	[BULK_TRANSLATE_JOB]: (env, job) => runBulkTranslate(env as BulkTranslateEnv, job),
	'user.erase-media': (env, job) => runEraseMedia(env, job),
	'video.purge': (env, job) => runVideoPurge(env as AdminServiceEnv, job),
	'user.sync-holds': (env, job) => syncUserHolds(env as AdminServiceEnv, job),
	'user.delete-data': (env, job) => runUserDelete(env as AdminServiceEnv, job),
	'user.erase-run': (env, job) => runRunUserErase(env as AdminServiceEnv, job),
	'profiles.restore-legacy': (env, job) => runLegacyRestore(env as AdminServiceEnv, job),
	// Profile emails compared with the accounts (lib/admin/profile-emails.ts)
	'profiles.repair-emails': (env, job) => runProfileEmails(env as ProfileEmailsEnv, job),
	// "Retry all failed" on the Jobs page (lib/admin/retryFailed.ts): each job through its own retry
	'jobs.retry-failed': (env, job) => runRetryFailedStep(env as never, job),
	// Thumbnail aspect repair (lib/thumbnail/repair.ts), started from the admin Processing page
	'videos.repair-thumbnails': (env, job) => runThumbnailRepairStep(env as ThumbnailRepairEnv, job) as unknown as Promise<JobOutcome>,
	// Ownership index rebuild (lib/search/ownershipRebuild.ts), started from the Errors page's drift flag
	'search.rebuild-ownership': (env, job) => runOwnershipRebuildStep(env as OwnershipRebuildEnv, job),
	// Admin list counts and indexes of migration 0154 (lib/admin/adminListIndexes.ts), started by an admin
	'search.rebuild-admin-lists': (env, job) => runAdminListsStep(env as never, job),
	// Bulk adds to a channel playlist above the inline cap, or after an inline write failed (lib/playlistBulk.ts)
	'playlist.add-videos': (env, job) => runPlaylistAddStep(env as PlaylistEnv, job),
	// Admin Tools import: a file's sidecars onto its video (lib/admin/importAttach.ts, wiki TOOLS-ADMIN TA-6)
	'import.attach': (env, job) => runImportAttach(env as AttachEnv, job),
	// The first and last MiB of originals, to tell which files of a folder a channel has (lib/admin/channelVideos.ts)
	'import.edge-hashes': (env, job) => runEdgeHashes(env as ChannelVideosEnv, job),
	'import.original-dates': (env, job) => runOriginalDates(env as never, job),
	'import.source-sync': (env, job) => runSourceSync(env as SourceSyncEnv, job),
	'import.takeout-match': (env, job) => runTakeoutJob(env as SourceSyncEnv, job),
	// CSAM takedown (lib/csam/contain.ts) and the image owner index it maps images with
	'csam.contain': (env, job) => runContainStep(env as ContainEnv, job),
	// Urgent/legal offline download revocation (E14-D8 / E14-S11a)
	'downloads.revoke': (env, job) => runDownloadRevokeJob(env as DownloadRevokeEnv, job),
	'images.index-owners': (env, job) => runImageIndexStep(env as never, job),
	// Pictures stored before uploads were written anew (lib/media/stored-pictures.ts)
	'images.write-anew': (env, job) => runStoredPicturesStep(env, job),
	// R2 transcode troubleshooting (lib/media/troubleshoot.ts), videos admin → Delivery
	'media.transcode-retry': (env, job) => runTranscodeAction(env as never, job),
	// Retry processing of every video in one filter (lib/processing/retry.ts), Media pipeline › Processing
	'processing.retry-all': async (env, job) => {
		return runProcessingRetryAllStep(env as never, job, async (e, filter, max) => {
			const ids: string[] = [];
			let offset = 0;
			while (ids.length < max) {
				const page = await loadProcessingCandidates(e, filter, Math.min(200, max - ids.length), undefined, offset);
				ids.push(...page.items.map((v) => v.id));
				if (page.next === null || page.next <= offset) break;
				offset = page.next;
			}
			return [...new Set(ids)].slice(0, max);
		});
	},
	'media.transcode-cancel': (env, job) => runTranscodeAction(env as never, job),
	// Payments (lib/billing/service.ts): webhooks, price sync, cancels, refunds, reconciles
	'billing.webhook': (env, job) => runWebhookJob(env as never, job),
	'billing.sync-prices': (env, job) => runSyncPricesJob(env as never, job),
	'billing.cancel': (env, job) => runCancelJob(env as never, job),
	'billing.refund': (env, job) => runRefundJob(env as never, job),
	'billing.reconcile': (env, job) => runReconcileJob(env as never, job),
	// Creator support (lib/support/jobs.ts, wiki AUN-MEMBERS §9.4)
	'support.webhook': (env, job) => runSupportWebhookJob(env as never, job),
	'support.release': (env, job) => runSupportReleaseJob(env as never, job),
	'support.reconcile': (env, job) => runSupportReconcileJob(env as never, job),
	'support.payee-sync': (env, job) => runSupportPayeeSyncJob(env as never, job),
	'support.dispute-deadline': (env, job) => runSupportDisputeDeadlineJob(env as never, job),
	'support.dormant': (env, job) => runSupportDormantJob(env as never, job),
	'support.payout-plan': (env, job) => runSupportPayoutPlanJob(env as never, job),
	'support.payout-fund': (env, job) => runSupportPayoutFundJob(env as never, job),
	'support.payout-send': (env, job) => runSupportPayoutSendJob(env as never, job),
	'support.payout-status': (env, job) => runSupportPayoutStatusJob(env as never, job),
	// Discovery ranking (lib/ranking/job.ts): hourly from the cron, or "Run now" in the videos admin
	'discovery.rank': (env, job) => runDiscoveryRankJob(env as DiscoveryEnv, job),
	// The admin guide copied from the wiki (lib/help/sync.ts, wiki AUN-ADMIN-HELP AH-22): every 5 minutes when it changed, or "Sync now"
	'help.sync': (env, job) => runHelpSyncJob(env as never, job),
	// Retention purge, videos side: started by admin-api's restorable purge run (hourly, or "Purge now")
	[RETENTION_PURGE_JOB]: (env, job) => runRetentionPurgeJob(env as AdminServiceEnv, job),
	// Analytics lake (lib/analytics/lake-rebuild.ts): hourly exact totals rebuilt from the raw events
	'analytics.lake-rebuild': (env, job) => runLakeRebuildJob(env as LakeRebuildEnv, job),
	// Objects whose index write failed, rewritten one by one from R2 (lib/search/repairs.ts)
	'search.repair-objects': (env, job) => runIndexRepairStep(env as RepairJobEnv, job),
	// A full search-table reconcile pass in queued steps (lib/search/backfill.ts), daily and from the Errors page
	'search.reconcile': (env, job) => runSearchReconcileStep(env as SearchReconcileEnv, job),
	// Kept upload originals past their retention, a page per step (lib/media/originals-sweep-job.ts), queued daily
	'media.sweep-originals': (env, job) => runOriginalsSweepStep(env as OriginalsSweepJobEnv, job),
	// A file Bunny lost, sent to it again from our own parts, a few pieces per step (lib/uploads/bunny-send.ts)
	'media.send-to-bunny': (env, job) => runBunnySendStep(env as BunnySendEnv, job),
	// Chat and reminders of deleted live streams (lib/live/metadata.ts, wiki E17)
	'live.purge-streams': (env, job) => runLivePurgeStep(env as LivePurgeEnv, job),
	// Caption changes a request could not finish: files, video record, texts of deleted versions (lib/captions/finish-changes.ts)
	'captions.finish-changes': (env, job) => runCaptionChangesStep(env as CaptionVersionsEnv, job),
	'captions.recover-transcripts': (env, job) => runTranscriptRecoveryStep(env as RecoverEnv, job),
};

