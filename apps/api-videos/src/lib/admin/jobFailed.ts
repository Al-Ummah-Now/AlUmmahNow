/**
 * What happens when an admin job fails for good: on its last attempt (lib/admin/jobs.ts handleAdminJobBatch) or
 * stopped by the watchdog (sweepStalledJobs). Kinds with an Errors page item of their own raise it; every other kind
 * gets flagAdminJobFailed's generic item with Retry (or none when the kind flags itself).
 */
import type { AdminJob } from '@al-ummah/shared-types';
import { CARD_JOB, flagCardPublishFailed } from '../cards/publish';
import { onImportAttachFailed } from './importAttach';
import { onSourceSyncFailed, SOURCE_SYNC_JOB_KIND } from '../importSources/job';
import { onTakeoutFailed, TAKEOUT_JOB_KIND } from '../importSources/takeout';
import { onSupportJobFailed } from '../support/jobs';
import { onBillingJobFailed } from '../billing/service';
import { DISCOVERY_RANK_JOB, flagDiscoveryRankFailed } from '../ranking/job';
import { LAKE_REBUILD_JOB, flagLakeRebuildFailed } from '../analytics/lake-rebuild';
import { HELP_SYNC_JOB, onHelpSyncFailed } from '../help/sync';
import { ERASE_MEDIA_JOB, onEraseMediaFailed } from '../privacy/erase-media';
import { flagAdminJobFailed } from './jobs';

export function adminJobFailed(jobEnv: never) {
	return (job: AdminJob, error: string): Promise<void> =>
		job.kind === CARD_JOB
			? Promise.resolve(flagCardPublishFailed(jobEnv, job, error))
			: job.kind.startsWith('billing.')
			? onBillingJobFailed(jobEnv, job, error)
			: job.kind.startsWith('support.')
				? onSupportJobFailed(jobEnv, job, error)
				: job.kind === ERASE_MEDIA_JOB
				? onEraseMediaFailed(jobEnv, job, error)
				: job.kind === DISCOVERY_RANK_JOB
				? Promise.resolve(flagDiscoveryRankFailed(jobEnv, job, error))
				: job.kind === HELP_SYNC_JOB
				? onHelpSyncFailed(jobEnv as never, job, error)
				: job.kind === LAKE_REBUILD_JOB
				? flagLakeRebuildFailed(jobEnv, job, error).then(() => undefined)
				: job.kind === 'import.attach'
					? onImportAttachFailed(jobEnv, job, error)
					: job.kind === SOURCE_SYNC_JOB_KIND
						? onSourceSyncFailed(jobEnv, job, error)
						: job.kind === TAKEOUT_JOB_KIND
							? onTakeoutFailed(jobEnv, job, error)
							// Every other kind: the generic Errors page item with Retry (or none when the kind flags itself)
							: Promise.resolve(void flagAdminJobFailed(jobEnv, job, error));
}
