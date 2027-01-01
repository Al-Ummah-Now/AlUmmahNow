/** What an admin has to look at after an export, an erase or the daily retention run (videos admin → Errors). One item per key. */
import { reportNeedsAction, resolveNeedsAction, type ErrorReporterEnv, type ExecutionContextLike } from '@al-ummah/shared-types';
import { logger } from '../logger';
import { EVENT_ARCHIVE_RETENTION_DAYS, RETENTION_BEHIND_DAYS, WATCH_HISTORY_RETENTION_DAYS, type RetentionResult, type SweepName } from './retention';

const ADMIN_PATH = '/channels';

/** A channel record that cannot be read: what it holds was left out of an export, or left in place by an erase. */
export function flagUnreadableChannel(env: unknown, ctx: ExecutionContextLike | undefined, purpose: 'export' | 'erase', channelId: string): void {
	logger.error('[Privacy] Channel record unreadable', { purpose, channelId });
	reportNeedsAction('api-videos', env as ErrorReporterEnv, ctx, {
		key: `privacy-channel-unreadable:${channelId}`,
		source: 'other',
		title: 'Channel record unreadable during a data export or erasure',
		message:
			purpose === 'erase'
				? 'The account was erased except for this channel and what is on it. Repair the record, then delete the channel.'
				: 'The export left this channel out. Repair the record, then the account can export again.',
		itemType: 'channel',
		itemId: channelId,
		itemUrl: `${ADMIN_PATH}/${encodeURIComponent(channelId)}`,
	});
}

/** A run needed another pass and could not be carried to it (lib/privacy/resume-state.ts). */
export function flagResumeUnavailable(env: unknown, ctx: ExecutionContextLike | undefined, purpose: 'export' | 'erase', error: unknown): void {
	reportNeedsAction('api-videos', env as ErrorReporterEnv, ctx, {
		key: `privacy-resume-unavailable:${purpose}`,
		source: 'other',
		title: `A data ${purpose === 'erase' ? 'erasure' : 'export'} could not be continued`,
		message: error instanceof Error ? error.message : 'INTERNAL_API_KEY is missing or unreadable, or the state is too long',
	});
}

const RETENTION_BEHIND_KEY = 'retention-behind';
const SWEEP_LABELS: Record<SweepName, string> = {
	watchHistory: `watch history (${WATCH_HISTORY_RETENTION_DAYS} days)`,
	events: `activity archive (${EVENT_ARCHIVE_RETENTION_DAYS} days)`,
	channelSections: `activity archive, channel section messages (${EVENT_ARCHIVE_RETENTION_DAYS} days)`,
	channelTabs: `activity archive, channel tab messages (${EVENT_ARCHIVE_RETENTION_DAYS} days)`,
	sectionEvents: `activity archive, channel section events (${EVENT_ARCHIVE_RETENTION_DAYS} days)`,
	tabEvents: `activity archive, channel tab events (${EVENT_ARCHIVE_RETENTION_DAYS} days)`,
};

/** After each daily retention run: one item while any sweep is behind, resolved by the first run with none (lib/privacy/retention.ts). */
export function flagRetentionBehind(env: unknown, ctx: ExecutionContextLike | undefined, behind: RetentionResult['behind']): void {
	if (behind.length === 0) {
		resolveNeedsAction(env as ErrorReporterEnv, ctx, RETENTION_BEHIND_KEY);
		return;
	}
	const list = behind.map(({ sweep, since }) => `${SWEEP_LABELS[sweep]}, not finished since ${since.slice(0, 10)}`).join('; ');
	logger.warn('[Retention] Cleanup is behind', { behind });
	reportNeedsAction('api-videos', env as ErrorReporterEnv, ctx, {
		key: RETENTION_BEHIND_KEY,
		source: 'ops',
		title: 'Cleanup of expired personal data is behind',
		message: `The daily cleanup has not got through all of this data for over ${RETENTION_BEHIND_DAYS} days, so some may be kept longer than the privacy policy says: ${list}. Each run goes on where the last one stopped. If this stays open, raise the share of that cleanup (SWEEP_SHARES in lib/privacy/retention.ts), or look for its errors on this page.`,
		itemType: 'retention',
		itemId: 'behind',
		extra: { sweeps: behind.map((b) => b.sweep).join(',') },
	});
}
