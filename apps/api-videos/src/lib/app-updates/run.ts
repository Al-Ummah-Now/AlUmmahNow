/**
 * Runs the release index (releases.ts) with its admin Errors reporting: a quarantined manifest or a
 * refused key list becomes one needs-action item per source and tag (wiki AUN-APP-UPDATES §3.2), and a repo
 * whose newest release hasn't reached the index for STALE_AFTER_MS (not read, a refused key list, a newer
 * release quarantined or waiting for its files) becomes one "release index is stale" item, resolved by the
 * first run that has everything again.
 */
import { emitJob, jobReason, reportNeedsAction, resolveNeedsAction, type ErrorReporterEnv, type JobsQueueEnv } from '@al-ummah/shared-types';
import { loadMobileAppsSettings, type AttestationEnv } from '../attestation/service';
import { logger } from '../logger';
import { CRON_SLACK_MS, STALE_AFTER_MS, checkReleaseFeeds, indexReleases, indexStaleness, readReleasesHealth, saveFeedMarks, type ChannelHealth, type IndexResult, type ReleasesEnv, type ReleasesHealth } from './releases';

export const STALE_ITEM_KEY = 'app-release-index:stale';

/** Failures the next run may clear on its own: worth a catch-up run before the hourly one */
const TRANSIENT = /^(rate_limited|deferred$|feed_|manifest_unreadable|key_list_unreadable$)/;
/** A catch-up run waits this long after the last run started (the ticks are 10 minutes apart) */
const CATCH_UP_AFTER_MS = 9 * 60_000;
/** The hourly run: the first 10-minute tick this long after the last run started */
const HOURLY_AFTER_MS = 55 * 60_000;

type RunEnv = ReleasesEnv & ErrorReporterEnv & AttestationEnv & JobsQueueEnv;

export async function runReleaseIndex(env: RunEnv, ctx: ExecutionContext | undefined, opts: { force?: boolean; recheckUnpublished?: boolean; fetchImpl?: typeof fetch; now?: () => Date } = {}): Promise<IndexResult> {
	const started = (opts.now?.() ?? new Date()).getTime();
	// No Team ID in Settings → Mobile apps: no app is in the App Store yet
	const { apple } = await loadMobileAppsSettings(env, opts.fetchImpl as never);
	const result = await indexReleases(env, {
		...opts,
		appStoreBundles: apple.teamId ? apple.apps.map((a) => a.bundleId) : [],
		onProblem: (p) =>
			reportNeedsAction('api-videos', env, ctx, {
				key: `app-release:${p.source}:${p.tag}`,
				source: 'ops',
				title: p.tag === 'update-keys' ? 'App update key list refused' : 'App release quarantined',
				message: `${p.source} ${p.tag}: ${p.reason}${p.detail ? ` (${p.detail.slice(0, 300)})` : ''}. No app is told about it and nothing links to it. Check the release workflow, the signing keys and whether the release was tampered with.`,
				itemType: 'app-release',
				itemId: `${p.source}:${p.tag}`,
				extra: { source: p.source, repo: p.repo, tag: p.tag, reason: p.reason },
			}),
	});
	if (result.staleItem && result.health) reportStaleness(env, ctx, result);
	await emitIndexJob(env, ctx, result, started, (opts.now?.() ?? new Date()).getTime());
	return result;
}

/** The run on the jobs dashboard (docs/admin/JOBS-DASHBOARD.md): failed when a source could not be read, whatever it found elsewhere. */
async function emitIndexJob(env: RunEnv, ctx: ExecutionContext | undefined, result: IndexResult, started: number, now: number): Promise<void> {
	if (result.skipped) return;
	const limited = result.rateLimited.length > 0;
	const failed = limited || result.feedErrors.length > 0;
	await emitJob(env, ctx, {
		id: 'app_index:releases',
		src: 'app_index',
		pipeline: 'apps',
		kind: 'app-index',
		state: failed ? 'failed' : 'succeeded',
		reason: failed ? (limited ? 'rate_limited' : jobReason(String(result.feedErrors[0]!.status)) ?? 'unavailable') : null,
		attempt: 1,
		run: String(started),
		createdAt: started,
		updatedAt: now,
		startedAt: started,
		finishedAt: now,
	});
}

/**
 * Tells the Errors page what the run already recorded (releases.ts `staleItem`): the stale item, refreshed while
 * stale, or resolved once after. No KV write here: the run's own marker is gone by now.
 */
function reportStaleness(env: RunEnv, ctx: ExecutionContext | undefined, result: IndexResult): void {
	try {
		if (result.staleItem === 'resolved') {
			resolveNeedsAction(env, ctx, STALE_ITEM_KEY);
			return;
		}
		const health = result.health as ReleasesHealth;
		const s = indexStaleness(health, new Date(Date.parse(health.runAt) + CRON_SLACK_MS));
		if (!s.stale) return;
		const hours = Math.floor(STALE_AFTER_MS / 3600_000);
		const list = s.repos
			.map((r) => `${r.repo}${r.channel ? ` (${r.channel} channel)` : ''} (${r.since ? `last read in full ${r.since}` : 'never read in full'}${r.reason ? `; ${r.reason}` : ''}${r.detail ? `: ${r.detail}` : ''})`)
			.join(', ');
		logger.warn('[AppUpdates] Release index is stale', { repos: s.repos });
		reportNeedsAction('api-videos', env, ctx, {
			key: STALE_ITEM_KEY,
			source: 'ops',
			title: 'App release index is stale',
			message: `The newest releases of these GitHub repos haven't reached the app release index for over ${hours} hours: ${list}. They are not offered, and update checks that would hear "nothing newer" are told the server can't confirm the latest version. A rate limit or a failed download is retried every 10 minutes; a refused key list, a quarantined release or a tag with no release files needs someone to look (App config → Releases).`,
			itemType: 'app-release-index',
			itemId: 'stale',
			extra: { repos: s.repos.map((r) => `${r.repo}${r.channel ? `:${r.channel}` : ''}`).join(','), reasons: s.repos.map((r) => r.reason ?? '').join(','), details: s.repos.map((r) => r.detail ?? '').join(','), lastOkAt: s.lastOkAt ?? '' },
		});
	} catch (error) {
		logger.warn('[AppUpdates] Stale index not reported', { error: error instanceof Error ? error.message : String(error) });
	}
}

/** A channel record whose last failure came after its last full read, for a reason another run may clear */
const passing = (s: ChannelHealth | undefined): boolean => Boolean(s?.reason && s.failedAt && (!s.okAt || s.failedAt >= s.okAt) && TRANSIENT.test(s.reason));

/**
 * The 10-minute tick (index.ts). The release index runs here, not in the hourly invocation, whose subscription
 * import may spend 900 of its 1000 subrequests: hourly (the first tick 55 minutes after the last run started, or
 * the first one ever), and sooner when the last run left a GitHub repo unread for a reason the next run may clear (a
 * rate limit, a feed, release file or key list download that failed, more tags than one run reads, the feed read
 * only through `releases/latest`), 9 minutes after it. A refused key list, a quarantined release or a waiting tag
 * don't hurry it: another run doesn't change them. A run still going is skipped (indexReleases' running marker).
 *
 * Every other tick asks whether a repo's release feed changed (checkReleaseFeeds: 4 conditional requests, two small
 * KV reads) and runs the index when one did, so a release is offered about 10 minutes after it is published. The
 * new marks are saved only after that run, so one that was skipped or broke off is followed again by the next tick.
 */
export async function runReleaseIndexIfDue(env: RunEnv, ctx: ExecutionContext | undefined, opts: { fetchImpl?: typeof fetch; now?: () => Date } = {}): Promise<IndexResult | null> {
	const now = (opts.now ?? (() => new Date()))();
	const health = await readReleasesHealth(env.APP_CONFIG);
	// A record whose run time doesn't parse counts as never run (NaN would stop every run)
	const runAt = health ? Date.parse(health.runAt) : NaN;
	const since = Number.isFinite(runAt) ? now.getTime() - runAt : Infinity;
	const behind = Boolean(health && Object.values(health.sources).some((s) => passing(s) || passing(s?.beta)));
	if (since >= HOURLY_AFTER_MS || (behind && since >= CATCH_UP_AFTER_MS)) return runReleaseIndex(env, ctx, opts);
	const kv = env.APP_CONFIG;
	// Too soon after the last run (a retried tick), or a passing failure waiting for its catch-up
	if (!kv || behind || since < CATCH_UP_AFTER_MS) return null;
	const feeds = await checkReleaseFeeds(kv, opts.fetchImpl);
	if (!feeds?.changed.length) return null;
	const result = await runReleaseIndex(env, ctx, opts);
	if (!result.skipped) await saveFeedMarks(kv, feeds.marks);
	return result;
}
