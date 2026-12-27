/**
 * Creates the Cloudflare resources a release's configs bind to but that may
 * not exist yet (a new binding's first deploy would otherwise fail):
 *
 *   node --experimental-strip-types scripts/release/ensure-resources.ts --env qa|stage|production
 *
 * Idempotent: existing queues and buckets are left alone. Add a resource here
 * in the same PR that first binds it.
 *
 * Secrets Store placeholders: a secret a config binds before its real value is
 * known is created with the value `unset` (the code treats it as missing) and
 * the `workers` scope. Create only: an existing secret, placeholder or real, is
 * never read or changed; the owner pastes the real value over the placeholder.
 *
 * Turnstile hostnames: the env's www hostnames are appended to the production widget's
 * allowed domains when no listed domain already covers them (a domain authorizes all its
 * subdomains). Append only: a listed domain is never removed or changed. QA and stage
 * render Cloudflare's test key, but their www hosts are listed too so the real widget
 * can be tried there (owner, 2026-11-15: www newsletter).
 */
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { CfApiError, createCfClient, type CfClient } from './cf-api.ts';

export type ResourceEnv = 'qa' | 'stage' | 'production';

export interface Resources {
	queues: string[];
	buckets: string[];
	/**
	 * Buckets whose objects expire after this many days (an R2 lifecycle rule, the bucket's only one).
	 * QA and stage source maps (cost review 2026-11-14: sourcemaps-qa held 95k objects, 11 GB, one set
	 * per main push): a stack older than that is not symbolicated, nothing else changes.
	 */
	expireAfterDays?: Record<string, number>;
	/** Extra lifecycle rules on part of a bucket (bucket → rules), kept beside any other rule. */
	prefixExpiry?: Record<string, PrefixExpiry[]>;
	/** Secrets Store secrets created with PLACEHOLDER_SECRET_VALUE when missing (store id → names). */
	placeholderSecrets?: Record<string, string[]>;
	/** Hostnames the Turnstile widget (sitekey) must allow; appended when not covered. */
	turnstileHostnames?: { sitekey: string; hostnames: string[] };
}

/** The account's Secrets Store (every app's secrets_store_secrets bindings). */
export const SECRETS_STORE_ID = '985716794e4f441c9fea0474e9601aa1';
/** What a placeholder holds; lib/youtube-import/settings.ts UNSET_SECRET reads it as no secret. */
export const PLACEHOLDER_SECRET_VALUE = 'unset';

/** Days a source map is kept, by environment; production keeps every release's. */
const SOURCEMAP_DAYS: Partial<Record<ResourceEnv, number>> = { qa: 14, stage: 30 };
/** Days diagnostic log bundles are kept in R2, across every environment. */
const DIAGNOSTICS_DAYS = 30;
/** Days raw analytics lake events are kept (wiki AUN-ANALYTICS-LAKE, design T9: 13 months). */
export const ANALYTICS_LAKE_DAYS = 395;
/** Unfinished encodes (apps/media jobs.ts workPrefix): deleted when their job ends; this is the backstop. */
export const TRANSCODE_WORK_RULE: PrefixExpiry = { id: 'al-ummah-transcode-work', prefix: 'transcode-work/', days: 7 };
export const EXPIRY_RULE_ID = 'al-ummah-expire';
/**
 * The lake's daily viewer keys (keys/viewer/<day>): the processor deletes each one hourly once its
 * day is 3 days old; this rule is the backstop when that purge fails (wiki AUN-ANALYTICS-LAKE §3).
 */
export const VIEWER_KEYS_RULE: PrefixExpiry = { id: 'al-ummah-lake-viewer-keys', prefix: 'keys/viewer/', days: 3 };

/** The lake rebuild's per-run checkpoints (state/v1/run=…): kept until the run can no longer resume (2 h), removed by this rule and by later runs. */
export const LAKE_STATE_RULE: PrefixExpiry = { id: 'al-ummah-lake-run-state', prefix: 'state/', days: 1 };
/** Diagnostics of raw lake lines the rebuild could not read (types and lengths, never values), written before compaction deletes the file (Errors page item). Corrupt-file markers live under corrupt/, covered by the bucket's 395-day rule only. */
export const LAKE_QUARANTINE_RULE: PrefixExpiry = { id: 'al-ummah-lake-quarantine', prefix: 'quarantine/', days: 30 };
/**
 * Qualified-viewer pairs (viewers/v1/day=…): the rebuild deletes a day's pairs once its viewer counts
 * are final (the first run after D+4 00:00 UTC); this rule is the backstop when that purge fails.
 * 5 days, not 4: a day's first pairs are written at about D 01:00, and the rule must not remove them
 * before the final count reads them (wiki AUN-ANALYTICS-LAKE, retention).
 */
export const LAKE_VIEWERS_RULE: PrefixExpiry = { id: 'al-ummah-lake-viewer-pairs', prefix: 'viewers/', days: 5 };
/**
 * Raw batch files (events/v1/…) hold viewer hashes. The rebuild compacts and deletes them within
 * about an hour, but one that can't be decoded is only marked, never deleted (corrupt/v1/); this
 * rule removes it, and any raw file a stalled rebuild left, on the viewer pairs' schedule, so no
 * hash outlives D+4 (wiki AUN-ANALYTICS-LAKE, retention).
 */
export const LAKE_RAW_RULE: PrefixExpiry = { id: 'al-ummah-lake-raw', prefix: 'events/', days: 5 };

export interface PrefixExpiry {
	id: string;
	prefix: string;
	days: number;
}

/** The production Turnstile widget "al-ummah-now-production" (docs/features/bot-protection.md). */
export const TURNSTILE_SITEKEY = '0x4AAAAAAGYo3M-KEXkp9iCk';
/** www's custom domains per env (AlUmmahNowUI apps/www/wrangler.jsonc routes): the newsletter form. */
export const WWW_HOSTNAMES: Record<ResourceEnv, string[]> = {
	production: ['alummahnow.net', 'www.alummahnow.net'],
	stage: ['stage.alummahnow.net', 'www.stage.alummahnow.net'],
	qa: ['qa.alummahnow.net', 'www.qa.alummahnow.net'],
};
/** The token permission the Turnstile step needs. */
export const TURNSTILE_PERMISSION = 'Account > Turnstile > Edit';

/** True when `host` is `domain` or one of its subdomains. */
export function coveredBy(host: string, domain: string): boolean {
	const h = host.toLowerCase();
	const d = domain.toLowerCase().replace(/^\*\./, '');
	return h === d || h.endsWith(`.${d}`);
}

/** Resources by environment. Production names have no suffix. */
export function resourcesFor(env: ResourceEnv): Resources {
	const s = env === 'production' ? '' : `-${env}`;
	return {
		// Errors page: async ingest and its dead letters (apps/admin-api ErrorsIngest.ts)
		// R2 video delivery (apps/media): transcode jobs and their dead letters (DLQ name ends in the env, see queue-consumers)
		// Status page subscriptions (apps/admin-api lib/status-notify.ts; producers admin-api and apps/status)
		// Move from YouTube jobs (apps/api-videos lib/youtube-import/jobs.ts; dead letters go to the shared al-ummah-now-dlq)
		// Account events from Auth (apps/api-videos lib/account-events/jobs.ts; dead letters go to the shared al-ummah-now-dlq)
		// Cost monitor jobs (apps/cost-monitor src/jobs.ts, COST-1): collection and product pulls, and their dead letters
		// URL pulls (apps/api-videos lib/agents/pull.ts, wiki AUN-AGENTS §6.3) and their dead letters
		// The jobs dashboard (apps/admin-api lib/jobs-dashboard/queue.ts; producers api-videos, processor, scheduler) and its dead letters
		queues: [`al-ummah-now-release-notes${s}`, `al-ummah-now-release-notes-dlq${s}`, `al-ummah-now-errors${s}`, `al-ummah-now-errors-dlq${s}`, `al-ummah-now-transcode${s}`, `al-ummah-now-transcode-dlq${s}`, `al-ummah-now-yt-import${s}`, `al-ummah-now-account-events${s}`, `al-ummah-now-status-notify${s}`, `al-ummah-cost-jobs${s}`, `al-ummah-cost-jobs-dlq${s}`, `al-ummah-now-video-pull${s}`, `al-ummah-now-video-pull-dlq${s}`, `al-ummah-now-jobs${s}`, `al-ummah-now-jobs-dlq${s}`],
		// Private source maps of the web apps (apps/admin-api lib/sourcemaps.ts; upload-sourcemaps.ts)
		// Renditions served from media.<env>.alummahnow.net (docs/media-delivery/R2-DELIVERY-PLAN.md)
		// (public, behind the R2 custom domain) and private/unlisted ones (no public access; the media Worker serves them)
		// CSAM evidence (docs/specs/CSAM-RESPONSE.md §4): private, never public, no lifecycle rule
		// Diagnostic log bundles (apps/admin-api lib/error-diagnostics.ts): private, 30-day expiry in every env
		// Analytics lake (apps/processor src/lake, wiki AUN-ANALYTICS-LAKE): private, raw events kept 395 days
		buckets: [`al-ummah-now-sourcemaps${s}`, `al-ummah-now-diagnostics${s}`, `al-ummah-now-media${s}`, `al-ummah-now-media-private${s}`, `al-ummah-now-media-originals${s}`, `al-ummah-now-csam-evidence${s}`, `al-ummah-now-analytics-lake${s}`],
		expireAfterDays: {
			...(SOURCEMAP_DAYS[env] ? { [`al-ummah-now-sourcemaps${s}`]: SOURCEMAP_DAYS[env]! } : {}),
			[`al-ummah-now-diagnostics${s}`]: DIAGNOSTICS_DAYS,
			[`al-ummah-now-analytics-lake${s}`]: ANALYTICS_LAKE_DAYS,
		},
		prefixExpiry: { [`al-ummah-now-analytics-lake${s}`]: [VIEWER_KEYS_RULE, LAKE_STATE_RULE, LAKE_QUARANTINE_RULE, LAKE_VIEWERS_RULE, LAKE_RAW_RULE], [`al-ummah-now-media-private${s}`]: [TRANSCODE_WORK_RULE] },
		// Move from YouTube: the Google OAuth client secret (api-videos GOOGLE_OAUTH_CLIENT_SECRET, docs/features/youtube-import.md)
		// Platform settings → Credentials: the Cloudflare token manager (admin-api CF_TOKEN_MANAGER), one for every env
		// Agent connector (apps/mcp AGENT_MCP_CLIENT_SECRET): AlUmmahNowAuth rotate-client-secret.ts writes the real value
		placeholderSecrets: { [SECRETS_STORE_ID]: [`google-oauth-client-secret${s}`, 'cloudflare-token-manager', `mcp-gateway-client-secret${s}`] },
		// www newsletter sign-up renders the widget (AlUmmahNowUI apps/www NewsletterForm)
		turnstileHostnames: { sitekey: TURNSTILE_SITEKEY, hostnames: WWW_HOSTNAMES[env] },
	};
}

export async function ensureResources(cf: CfClient, wanted: Resources, log: (line: string) => void = console.log): Promise<{ created: string[] }> {
	const created: string[] = [];
	const existing = new Set<string>();
	for (let page = 1; page <= 20; page++) {
		const queues = await cf.request<{ queue_name: string }[]>('GET', `/queues?page=${page}&per_page=100`);
		for (const q of queues ?? []) existing.add(q.queue_name);
		if (!queues || queues.length < 100) break;
	}
	for (const name of wanted.queues) {
		if (existing.has(name)) continue;
		await cf.request('POST', '/queues', { queue_name: name });
		created.push(`queue ${name}`);
		log(`Created queue ${name}`);
	}
	for (const name of wanted.buckets) {
		try {
			await cf.request('GET', `/r2/buckets/${encodeURIComponent(name)}`);
		} catch (error) {
			if (!(error instanceof CfApiError) || error.status !== 404) throw error;
			await cf.request('POST', '/r2/buckets', { name });
			created.push(`bucket ${name}`);
			log(`Created R2 bucket ${name}`);
		}
	}
	for (const [name, days] of Object.entries(wanted.expireAfterDays ?? {})) {
		if (name.includes('csam')) throw new Error(`${name}: CSAM evidence never gets a lifecycle rule`);
		const maxAge = days * 86_400;
		const current = await cf.request<{ rules?: LifecycleRule[] }>('GET', `/r2/buckets/${encodeURIComponent(name)}/lifecycle`);
		const rules = current?.rules ?? [];
		const ours = rules.find((r) => r.id === EXPIRY_RULE_ID);
		if (ours?.enabled && ours.deleteObjectsTransition?.condition?.maxAge === maxAge) continue;
		// The PUT replaces the bucket's rules: keep any other rule as it is
		const next: LifecycleRule[] = [
			...rules.filter((r) => r.id !== EXPIRY_RULE_ID),
			{ id: EXPIRY_RULE_ID, enabled: true, conditions: { prefix: '' }, deleteObjectsTransition: { condition: { type: 'Age', maxAge } } },
		];
		await cf.request('PUT', `/r2/buckets/${encodeURIComponent(name)}/lifecycle`, { rules: next });
		created.push(`lifecycle ${name} ${days}d`);
		log(`Objects in ${name} now expire after ${days} days`);
	}
	for (const [name, wantedRules] of Object.entries(wanted.prefixExpiry ?? {})) {
		if (name.includes('csam')) throw new Error(`${name}: CSAM evidence never gets a lifecycle rule`);
		const current = await cf.request<{ rules?: LifecycleRule[] }>('GET', `/r2/buckets/${encodeURIComponent(name)}/lifecycle`);
		const rules = current?.rules ?? [];
		const ruleOf = (r: PrefixExpiry): LifecycleRule => ({ id: r.id, enabled: true, conditions: { prefix: r.prefix }, deleteObjectsTransition: { condition: { type: 'Age', maxAge: r.days * 86_400 } } });
		const missing = wantedRules.filter((want) => {
			const have = rules.find((r) => r.id === want.id);
			return !(have?.enabled && have.conditions?.prefix === want.prefix && have.deleteObjectsTransition?.condition?.maxAge === want.days * 86_400);
		});
		if (!missing.length) continue;
		const ids = new Set(missing.map((r) => r.id));
		await cf.request('PUT', `/r2/buckets/${encodeURIComponent(name)}/lifecycle`, { rules: [...rules.filter((r) => !ids.has(r.id)), ...missing.map(ruleOf)] });
		for (const r of missing) {
			created.push(`lifecycle ${name} ${r.prefix} ${r.days}d`);
			log(`Objects under ${r.prefix} in ${name} now expire after ${r.days} days`);
		}
	}
	for (const [storeId, names] of Object.entries(wanted.placeholderSecrets ?? {})) {
		const present = new Set<string>();
		for (let page = 1; page <= 20; page++) {
			const secrets = await cf.request<{ name: string }[]>('GET', `/secrets_store/stores/${storeId}/secrets?page=${page}&per_page=100`);
			for (const secret of secrets ?? []) present.add(secret.name);
			if (!secrets || secrets.length < 100) break;
		}
		for (const name of names) {
			if (present.has(name)) continue;
			await cf.request('POST', `/secrets_store/stores/${storeId}/secrets`, [
				{ name, value: PLACEHOLDER_SECRET_VALUE, scopes: ['workers'], comment: 'Placeholder: paste the real value over it' },
			]);
			created.push(`secret ${name} (placeholder)`);
			log(`Created Secrets Store placeholder ${name}`);
		}
	}
	if (wanted.turnstileHostnames) {
		const { sitekey, hostnames } = wanted.turnstileHostnames;
		try {
			const { added, covered } = await ensureTurnstileHostnames(cf, sitekey, hostnames);
			for (const { host, by } of covered) log(`Turnstile widget ${sitekey} already allows ${host} (covered by ${by})`);
			for (const host of added) {
				created.push(`turnstile ${host}`);
				log(`Turnstile widget ${sitekey} now allows ${host}`);
			}
		} catch (error) {
			// Checked last so a token without Turnstile access still ensures everything above
			if (!(error instanceof CfApiError) || (error.status !== 403 && error.status !== 401)) throw error;
			log(`::warning::Turnstile hostnames not checked (${error.message}): the token needs ${TURNSTILE_PERMISSION}`);
		}
	}
	return { created };
}

interface TurnstileWidget {
	sitekey: string;
	name: string;
	mode: string;
	domains: string[];
	[key: string]: unknown;
}

/** Fields the widget PUT takes; everything else in the GET (dates, secret) is left out. */
const WIDGET_FIELDS = ['name', 'mode', 'bot_fight_mode', 'clearance_level', 'ephemeral_id', 'offlabel', 'region'] as const;

/**
 * Appends to the widget's allowed domains each hostname no listed domain covers; returns those added
 * and, for the rest, the listed domain that covers each.
 * Never removes or reorders a listed domain.
 */
export async function ensureTurnstileHostnames(cf: CfClient, sitekey: string, hostnames: string[]): Promise<{ added: string[]; covered: { host: string; by: string }[] }> {
	const widget = await cf.request<TurnstileWidget>('GET', `/challenges/widgets/${encodeURIComponent(sitekey)}`);
	const domains = widget.domains ?? [];
	const covered: { host: string; by: string }[] = [];
	const missing: string[] = [];
	for (const host of new Set(hostnames.map((h) => h.toLowerCase()))) {
		const by = domains.find((d) => coveredBy(host, d));
		if (by) covered.push({ host, by });
		else missing.push(host);
	}
	if (missing.length === 0) return { added: [], covered };
	const body: Record<string, unknown> = { domains: [...domains, ...missing] };
	for (const field of WIDGET_FIELDS) if (widget[field] !== undefined) body[field] = widget[field];
	await cf.request('PUT', `/challenges/widgets/${encodeURIComponent(sitekey)}`, body);
	return { added: missing, covered };
}

interface LifecycleRule {
	id: string;
	enabled: boolean;
	conditions: { prefix: string };
	deleteObjectsTransition?: { condition?: { type: 'Age'; maxAge: number } };
	[key: string]: unknown;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	const i = process.argv.indexOf('--env');
	const env = (i >= 0 ? process.argv[i + 1] : '') as ResourceEnv;
	if (!['qa', 'stage', 'production'].includes(env)) {
		process.stderr.write('usage: ensure-resources.ts --env qa|stage|production\n');
		process.exit(2);
	}
	ensureResources(createCfClient(), resourcesFor(env))
		.then(({ created }) => console.log(created.length ? `Created: ${created.join(', ')}` : `All ${env} resources exist.`))
		.catch((error) => {
			// A token without Queues/R2 permission cannot check; the resources were created
			// when they were added (this script, run with an account login), so deploy goes on
			if (error instanceof CfApiError && (error.status === 403 || error.status === 401)) {
				console.log(`::warning::Could not check ${env} resources (${error.message}); assuming they exist`);
				return;
			}
			console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
			process.exit(1);
		});
}
