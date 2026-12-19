/**
 * Internal release index routes (wiki AUN-APP-UPDATES §4.2), behind the INTERNAL_API_KEY middleware
 * on /internal/*; admin-api calls them for the App config page's Releases tab.
 *
 * - GET  /internal/app-config/releases          the `releases` document (empty when none yet), with the index's
 *                                                health (`health`, `staleness`: when each GitHub repo was last read in full)
 * - POST /internal/app-config/releases/refresh  run the index now; 429 while a run is going
 * - PUT  /internal/app-config/releases/available  mark a TestFlight or Amazon upload available (null clears)
 */
import { z } from 'zod';
import { APP_RELEASE_REPOS, APP_CONFIG_SEMVER, DownloadsVisibilitySchema } from '@al-ummah/shared-types';
import { PublicRoute } from '../../base';
import { APPS, PLATFORMS } from '../../lib/app-config';
import { AVAILABILITY_KEY, type AvailabilityDocument } from '../../lib/app-updates/answer';
import type { AppContext } from '../../base';
import { apiError } from '../../lib/api-error';
import { logger } from '../../lib/logger';
import { readDownloadsVisibility, writeDownloadsVisibility } from '../../lib/app-updates/downloads';
import { forgetFeatureCaches } from '../../lib/features';
import { STALE_AFTER_MS, ReleaseNotesUnavailableError, indexStaleness, readReleaseNotesForTag, readReleases, readReleasesHealth } from '../../lib/app-updates/releases';
import { runReleaseIndex } from '../../lib/app-updates/run';

/** The Releases tab's health line: when each GitHub repo was last read in full, and whether the index is stale. */
function healthView(health: Awaited<ReturnType<typeof readReleasesHealth>>) {
	return { health, staleness: { ...indexStaleness(health, new Date()), afterHours: STALE_AFTER_MS / 3600_000 } };
}

export class AppReleasesGet extends PublicRoute {
	schema = {
		tags: ['Internal'],
		summary: 'Read the app release index (internal)',
		responses: { '200': { description: 'The release index' }, '401': { description: 'Missing or wrong X-API-Key' } },
	};

	async handle(c: AppContext) {
		const [doc, downloadsVisibility, health] = await Promise.all([
			readReleases(c.env.APP_CONFIG),
			readDownloadsVisibility(c.env.APP_CONFIG),
			readReleasesHealth(c.env.APP_CONFIG),
		]);
		// The admin's TestFlight and Amazon Available marks, for the Releases tab
		const availability = ((await c.env.APP_CONFIG?.get(AVAILABILITY_KEY, { type: 'json' })) ?? {}) as AvailabilityDocument;
		return c.json({ success: true, result: { ...doc, availability, downloadsVisibility, ...healthView(health) } });
	}
}

export class AppReleaseNotesGet extends PublicRoute {
	schema = {
		tags: ['Internal'],
		summary: 'Read verified app release notes for a tag (internal)',
		request: { query: z.object({ repo: z.enum(APP_RELEASE_REPOS), tag: z.string().regex(/^[\w][\w.+-]{0,99}$/) }) },
		responses: { '200': { description: 'Verified notes and app/platform pairs, if available' }, '503': { description: 'GitHub could not be read for a tag the index has not stored; try again later' }, '401': { description: 'Missing or wrong X-API-Key' } },
	};

	async handle(c: AppContext) {
		const { query } = await this.getValidatedData<typeof this.schema>();
		try {
			const result = await readReleaseNotesForTag(c.env.APP_CONFIG, query.repo, query.tag);
			return c.json({ success: true, result });
		} catch (error) {
			if (!(error instanceof ReleaseNotesUnavailableError)) throw error;
			// GitHub is down or limiting: the caller retries, and the stored notes (if any) were already tried
			logger.warn('[AppReleases] GitHub could not be read for release notes', { repo: query.repo, reason: error.reason });
			return apiError(c, 503, 'service_unavailable', { error: 'github_unavailable' }, { 'Retry-After': '300' });
		}
	}
}

export class AppReleasesRefresh extends PublicRoute {
	schema = {
		tags: ['Internal'],
		summary: 'Run the app release index now (internal)',
		responses: {
			'200': { description: 'What the run found, and the index after it' },
			'429': { description: 'A run is already going' },
			'503': { description: 'APP_CONFIG is not bound' },
			'401': { description: 'Missing or wrong X-API-Key' },
		},
	};

	async handle(c: AppContext) {
		if (!c.env.APP_CONFIG) return apiError(c, 503, 'service_unavailable', { error: 'app_config_unbound' });
		// The admin just published a release: look at tags still waiting for their files now
		const run = await runReleaseIndex(c.env as never, c.executionCtx as ExecutionContext, { recheckUnpublished: true });
		if (run.skipped === 'running') return apiError(c, 429, 'rate_limited', { error: 'release_index_running' });
		forgetFeatureCaches();
		const [doc, health] = await Promise.all([readReleases(c.env.APP_CONFIG), readReleasesHealth(c.env.APP_CONFIG)]);
		return c.json({ success: true, result: { run, releases: { ...doc, ...healthView(run.health ?? health) } } });
	}
}

export class AppReleasesAvailablePut extends PublicRoute {
	schema = {
		tags: ['Internal'],
		summary: 'Mark a TestFlight or Amazon upload available (internal)',
		request: {
			body: {
				content: {
					'application/json': {
						schema: z.object({
							app: z.enum(APPS),
							platform: z.enum(PLATFORMS),
							source: z.enum(['testflight', 'amazon']),
							version: z.string().regex(APP_CONFIG_SEMVER).nullable(),
						}),
					},
				},
			},
		},
		responses: { '200': { description: 'The availability document' }, '401': { description: 'Missing or wrong X-API-Key' }, '503': { description: 'APP_CONFIG is not bound' } },
	};

	async handle(c: AppContext) {
		const { body } = await this.getValidatedData<typeof this.schema>();
		const kv = c.env.APP_CONFIG;
		if (!kv) return apiError(c, 503, 'service_unavailable', { error: 'app_config_unbound' });
		const doc = ((await kv.get(AVAILABILITY_KEY, { type: 'json' })) ?? {}) as AvailabilityDocument;
		const key = `${body.app}/${body.platform}/${body.source}`;
		if (body.version) doc[key] = body.version;
		else delete doc[key];
		await kv.put(AVAILABILITY_KEY, JSON.stringify(doc));
		return c.json({ success: true, result: doc });
	}
}

export class AppDownloadsVisibilityGet extends PublicRoute {
	schema = {
		tags: ['Internal'],
		summary: 'Read public downloads per-app/platform visibility (internal)',
		responses: { '200': { description: 'Visibility map' }, '401': { description: 'Missing or wrong X-API-Key' } },
	};

	async handle(c: AppContext) {
		const value = await readDownloadsVisibility(c.env.APP_CONFIG);
		return c.json({ success: true, result: value });
	}
}

export class AppDownloadsVisibilityPut extends PublicRoute {
	schema = {
		tags: ['Internal'],
		summary: 'Save public downloads per-app/platform visibility (internal)',
		request: {
			body: {
				content: { 'application/json': { schema: DownloadsVisibilitySchema } },
			},
		},
		responses: {
			'200': { description: 'Saved visibility map' },
			'400': { description: 'Invalid visibility map' },
			'401': { description: 'Missing or wrong X-API-Key' },
			'503': { description: 'APP_CONFIG is not bound' },
		},
	};

	async handle(c: AppContext) {
		const kv = c.env.APP_CONFIG;
		if (!kv) return apiError(c, 503, 'service_unavailable', { error: 'app_config_unbound' });
		const { body } = await this.getValidatedData<typeof this.schema>();
		const saved = await writeDownloadsVisibility(kv, body);
		forgetFeatureCaches();
		return c.json({ success: true, result: saved });
	}
}
