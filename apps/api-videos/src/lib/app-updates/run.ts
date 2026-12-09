/**
 * Runs the release index (releases.ts) with its admin Errors reporting: a quarantined manifest or a
 * refused key list becomes one needs-action item per source and tag (wiki AUN-APP-UPDATES §3.2), and a repo
 * whose newest release hasn't reached the index for STALE_AFTER_MS (not read, a refused key list, a newer
 * release quarantined or waiting for its files) becomes one "release index is stale" item, resolved by the
 * first run that has everything again.
 */
import { reportNeedsAction, resolveNeedsAction, type ErrorReporterEnv } from '@al-ummah/shared-types';
import { loadMobileAppsSettings, type AttestationEnv } from '../attestation/service';
import { logger } from '../logger';
import { STALE_AFTER_MS, indexReleases, indexStaleness, markStaleReported, readReleasesHealth, type IndexResult, type ReleasesEnv, type ReleasesHealth } from './releases';

export const STALE_ITEM_KEY = 'app-release-index:stale';

/** Failures the next run may clear on its own: worth a catch-up run before the hourly one */
const TRANSIENT = /^(rate_limited|deferred$|feed_|manifest_unreadable|key_list_unreadable$)/;
/** A catch-up run waits this long after the last run */
const CATCH_UP_AFTER_MS = 9 * 60_000;

type RunEnv = ReleasesEnv & ErrorReporterEnv & AttestationEnv;

export async function runReleaseIndex(env: RunEnv, ctx: ExecutionContext | undefined, opts: { force?: boolean; recheckUnpublished?: boolean; fetchImpl?: typeof fetch; now?: () => Date } = {}): Promise<IndexResult> {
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
	if (result.health && env.APP_CONFIG) await reportStaleness(env, ctx, result.health, (opts.now ?? (() => new Date()))());
	return result;
}

/** Opens (or refreshes) the stale item while the index is stale; resolves it once, when it no longer is. */
async function reportStaleness(env: RunEnv, ctx: ExecutionContext | undefined, health: ReleasesHealth, now: Date): Promise<void> {
	const s = indexStaleness(health, now);
	try {
		if (s.stale) {
			const hours = Math.floor(STALE_AFTER_MS / 3600_000);
			const list = s.repos.map((r) => `${r.repo} (${r.since ? `last read in full ${r.since}` : 'never read in full'}${r.reason ? `; ${r.reason}` : ''}${r.detail ? `: ${r.detail}` : ''})`).join(', ');
			logger.warn('[AppUpdates] Release index is stale', { repos: s.repos });
			reportNeedsAction('api-videos', env, ctx, {
				key: STALE_ITEM_KEY,
				source: 'ops',
				title: 'App release index is stale',
				message: `The newest releases of these GitHub repos haven't reached the app release index for over ${hours} hours: ${list}. They are not offered, and update checks that would hear "nothing newer" are told the server can't confirm the latest version. A rate limit or a failed download is retried every 10 minutes; a refused key list, a quarantined release or a tag with no release files needs someone to look (App config → Releases).`,
				itemType: 'app-release-index',
				itemId: 'stale',
				extra: { repos: s.repos.map((r) => r.repo).join(','), reasons: s.repos.map((r) => r.reason ?? '').join(','), details: s.repos.map((r) => r.detail ?? '').join(','), lastOkAt: s.lastOkAt ?? '' },
			});
			if (!health.staleReportedAt && env.APP_CONFIG) await markStaleReported(env.APP_CONFIG, health, now.toISOString());
		} else if (health.staleReportedAt && env.APP_CONFIG) {
			resolveNeedsAction(env, ctx, STALE_ITEM_KEY);
			await markStaleReported(env.APP_CONFIG, health, null);
		}
	} catch (error) {
		logger.warn('[AppUpdates] Stale index not reported', { error: error instanceof Error ? error.message : String(error) });
	}
}

/**
 * The 10-minute cron: when the last run left a GitHub repo unread for a reason the next run may clear (a rate
 * limit, a feed, release file or key list download that failed, more tags than one run reads), run again now rather than at the next hour. A
 * refused key list, a quarantined release or a waiting tag don't qualify: another run doesn't change them. One
 * small KV read otherwise.
 */
export async function runReleaseIndexIfBehind(env: RunEnv, ctx: ExecutionContext | undefined, opts: { fetchImpl?: typeof fetch; now?: () => Date } = {}): Promise<IndexResult | null> {
	const now = (opts.now ?? (() => new Date()))();
	const health = await readReleasesHealth(env.APP_CONFIG);
	if (!health || now.getTime() - Date.parse(health.runAt) < CATCH_UP_AFTER_MS) return null;
	const behind = Object.values(health.sources).some((s) => s && s.reason && s.failedAt && (!s.okAt || s.failedAt > s.okAt) && TRANSIENT.test(s.reason));
	if (!behind) return null;
	return runReleaseIndex(env, ctx, opts);
}
