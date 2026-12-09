/**
 * The upload limits of a video's owner (#1429): the channel owner's tier, as the upload gate
 * resolves it (lib/creatorTiers.ts resolveCreator; roles unknown, so a stored super admin row
 * stands). Used where the real file is measured: the transcode job's length limit and Bunny's
 * reported length. Null when it can't be read: the file is then not refused for its length
 * (the upload gate already checked what the client said).
 */
import { tierUploadLimits, type TierUploadLimits } from '@al-ummah/shared-types';
import { resolveCreator } from '../creatorTiers';
import { logger } from '../logger';
import { uploadSubjectOf } from './lifecycle';

export async function ownerUploadLimits(
	env: { SEARCH_DB?: D1Database; channels?: R2Bucket },
	video: { userId?: string | null; channelId?: string | null } | null | undefined,
): Promise<TierUploadLimits | null> {
	if (!env.SEARCH_DB || !video?.userId) return null;
	try {
		const ownerId = await uploadSubjectOf(env, { userId: video.userId, channelId: video.channelId ?? '' });
		const creator = await resolveCreator(env.SEARCH_DB, { userId: ownerId, roles: null });
		return tierUploadLimits(creator.tier);
	} catch (error) {
		logger.warn('[Uploads] Could not read the owner’s upload limits', { userId: video.userId, error: error instanceof Error ? error.message : String(error) });
		return null;
	}
}

/**
 * The length limit a video's first processing is held to: none for a video already published
 * (a re-encode, a replacement), a backfill or an audio package, so nothing that plays today is refused,
 * and none for an admin's import (it skips the plan's gate at initiate too; wiki TOOLS-ADMIN TA-5).
 */
export function lengthLimitApplies(
	video: { uploadStatus?: string | null; r2?: { previous?: unknown } | null; adminImport?: unknown; tusUpload?: { adminImport?: unknown } | null },
	reason: string,
): boolean {
	if (reason === 'backfill' || reason === 'audio') return false;
	// The record's flag, or (a record from before it was kept) its TUS session's
	if (video.adminImport === true || video.tusUpload?.adminImport === true) return false;
	return video.uploadStatus !== 'ready' && !video.r2?.previous;
}
