/**
 * Stage-then-promote (docs/release-pipeline/SPEC.md §7): upload the already-built
 * workers as new versions, give them 0% traffic, smoke-test them through the
 * version-override header, then move 100% of traffic, smoke again, and roll back
 * automatically if anything fails. Same mechanics on stage (rehearsal) and prod.
 *
 *   node --experimental-strip-types scripts/release/promote.ts --env stage
 *   node --experimental-strip-types scripts/release/promote.ts --env production
 *
 * Expects the release build: dist/<app>/index.js for the plain workers (bundled
 * once with `wrangler deploy --dry-run --outdir`) and apps/web/.open-next,
 * apps/admin-web/.open-next for the two Next apps.
 * A worker that does not exist yet (first stage release) is created with one
 * `wrangler deploy` instead: that also attaches its custom domain and applies its
 * Durable Object migrations. It has nothing to roll back to.
 * For an existing worker with a pending additive Durable Object migration,
 * smoke the other candidates at 0%, apply the migration with its release bundle
 * via `wrangler deploy`, then smoke the combined release before moving the rest.
 * Writes release-result.json (previous and new version per worker).
 *
 * Skew protection (web, admin-web): each Next upload carries CF_DEPLOYMENT_MAPPING
 * (skew-mapping.ts), so pages opened on the version serving now keep being
 * served by it after the promote. Old versions are never deleted; a rollback
 * re-deploys a version together with its own mapping.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCfClient } from './cf-api.ts';
import { APPS } from './apps.ts';
import { pendingMigrationTag, readAppliedMigrationTag, type DurableObjectMigration } from './durable-object-migrations.ts';
import { parseJsonc } from './jsonc.ts';
import { resolveEnv, type WranglerConfig } from './wrangler-config.ts';
import { attachWhenMissing, ensureCustomDomains, expectedDomains } from './custom-domains.ts';
import { REQUEST_TIMEOUT_MS, runSmoke, HOSTS, VERSIONED_HEALTH, WORKERS, type CheckResult, type SmokeEnv } from './smoke.ts';
import { computeMapping, mappingVarArgs, readDeploymentId, SKEW_APPS, strandedPreviewDomain } from './skew-mapping.ts';
import { RELEASE_CHECK_HEADER } from '../../packages/shared-types/src/release-check.ts';
import { captureBuild, checkOldBuildServed, OLD_BUILD_RETRY, type BuildSnapshot } from './skew-check.ts';

export type ReleaseEnv = 'stage' | 'production';

export interface ReleaseApp {
	app: string;
	worker: string;
	/** Directory wrangler runs in */
	cwd: string;
	/** Config and env flags */
	configArgs: string[];
	migrations: DurableObjectMigration[];
	/** Prebuilt bundle to upload with --no-bundle (null: the config's own main, already built) */
	bundle: string | null;
}

/**
 * Promote order: queue consumers before producers, the APIs before the front
 * ends that call them (both 0% and 100% steps follow it).
 */
export const RELEASE_ORDER = ['processor', 'websocket-server', 'admin-api', 'api-videos', 'scheduler', 'web', 'admin-web'] as const;

const NEXT_APPS = new Set(['web', 'admin-web']);

export function releaseApps(root: string, env: ReleaseEnv): ReleaseApp[] {
	return RELEASE_ORDER.map((app) => {
		const rule = APPS.find((entry) => entry.app === app)!;
		const target = env === 'stage' ? rule.stage! : rule.production;
		const config = parseJsonc(readFileSync(join(root, rule.configPath), 'utf8')) as WranglerConfig;
		const { migrations = [] } = resolveEnv(config, target.env).config;
		if (!Array.isArray(migrations)) throw new Error(`${app}: Durable Object migrations must be an array`);
		return {
			app,
			worker: target.name!,
			cwd: join(root, rule.dir),
			configArgs: ['-c', relative(rule.dir, rule.configPath), ...(target.env ? ['--env', target.env] : [])],
			migrations: migrations as DurableObjectMigration[],
			bundle: NEXT_APPS.has(app) ? null : join(root, 'dist', app, 'index.js'),
		};
	});
}

/** "Worker Version ID: <uuid>" (versions upload) or "Current Version ID: <uuid>" (deploy). */
export function parseVersionId(output: string): string {
	const match = output.match(/(?:Worker|Current) Version ID:\s*([0-9a-f-]{36})/i);
	if (!match) throw new Error(`could not find the version id in wrangler output:\n${output.slice(-500)}`);
	return match[1];
}

/** The single version serving 100% (refuses to promote over an unfinished split). */
export function currentVersion(statusJson: string, worker: string): string {
	const status = JSON.parse(statusJson) as { versions: { version_id: string; percentage: number }[] };
	const full = status.versions.filter((v) => v.percentage === 100);
	if (status.versions.length !== 1 || full.length !== 1) {
		const split = status.versions.map((v) => `${v.version_id}@${v.percentage}%`).join(', ');
		throw new Error(`${worker} has a split deployment (${split}); finish or roll it back before releasing`);
	}
	return full[0].version_id;
}

/** wrangler's answer when the worker has never been deployed. */
export function isMissingWorker(message: string): boolean {
	return /does not exist on your account|code: 10007/i.test(message);
}

/**
 * Cloudflare failed the upload, not the bundle: an assets token it says is already used (100312),
 * its internal error (10013, 10001 from R2), a 5xx or a lost connection. A new upload asks for a new token.
 */
export function isCloudflareUploadFault(message: string): boolean {
	return /code: (?:100312|10013)\]|"code":10001\b|\b50[0234]:? (?:Internal Server Error|Bad Gateway|Service Unavailable|Gateway Time-?out)|fetch failed|ECONNRESET|ETIMEDOUT/i.test(message);
}

export const UPLOAD_TRIES = 3;
export const UPLOAD_PAUSE_MS = 10_000;

/**
 * What to show from a failed wrangler run: its [ERROR] blocks first (bundler
 * warnings can fill the tail and push the real error out), then the tail.
 */
export function wranglerFailureDetail(output: string, max = 2000): string {
	const text = output.replace(/\x1b\[[0-9;]*m/g, '').trim();
	const lines = text.split('\n');
	const errors: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		if (/\[ERROR\]/.test(lines[i])) errors.push(lines.slice(i, i + 6).join('\n'));
	}
	const head = errors.join('\n').slice(0, max);
	const tail = text.slice(-800);
	return head ? `${head}\n…\n${tail}` : tail;
}

/** Where a Worker answers after its triggers were deployed: Cloudflare's own setting, as one line of the release log. */
export function addressLine(worker: string, setting: { enabled?: unknown; previews_enabled?: unknown } | null): string {
	const state = (v: unknown) => (v === true ? 'ON' : v === false ? 'off' : 'unknown');
	return `${worker}: triggers deployed; workers.dev ${state(setting?.enabled)}, preview URLs ${state(setting?.previews_enabled)}`;
}

export type Runner = (cwd: string, args: string[], input?: string) => string;

export type DiscoveryWriterEnv = ReleaseEnv | 'qa';

const waitSync = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Fence previous writer proofs before moving traffic, including a rollback to a pre-barrier worker.
 * A write that Cloudflare failed is sent again, the same one: a write that did arrive is not fenced off by its own retry.
 */
export function selectDiscoveryWriter(run: Runner, env: DiscoveryWriterEnv, app: string, cwd: string, version: string | null, pause: (ms: number) => void = waitSync): void {
	if (app !== 'admin-api' && app !== 'api-videos') return;
	const bucket = env === 'production' ? 'global-settings' : env === 'stage' ? 'global-settings-stage' : 'global-settings-qa';
	const key = bucket + '/discovery/visibility/v1/target/' + app;
	const marker = JSON.stringify({ version, rollout: randomUUID() });
	for (let attempt = 1; ; attempt++) {
		try {
			run(cwd, ['r2', 'object', 'put', key, '--pipe', '--remote'], marker);
			return;
		} catch (error) {
			if (attempt === UPLOAD_TRIES || !isCloudflareUploadFault((error as Error).message)) throw error;
			console.log(`${app}: Cloudflare failed the writer marker, try ${attempt} of ${UPLOAD_TRIES}; sending it again`);
			pause(UPLOAD_PAUSE_MS);
		}
	}
}

export const runWrangler: Runner = (cwd, args, input) => {
	try {
		return execFileSync('npx', ['wrangler', ...args], {
			cwd,
			encoding: 'utf8',
			env: { ...process.env, CI: 'true' },
			input,
			stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
			maxBuffer: 32 * 1024 * 1024,
		});
	} catch (error) {
		const e = error as { stderr?: string; stdout?: string; message: string };
		throw new Error(`wrangler ${args.slice(0, 2).join(' ')} failed: ${wranglerFailureDetail(e.stderr || e.stdout || e.message)}`);
	}
};

export interface Released {
	app: string;
	worker: string;
	/** null: the worker was created by this release (bootstrap) */
	previous: string | null;
	candidate: string;
	/** A direct deploy applied this tag. Cloudflare blocks rollback to previous. */
	migrationTag?: string;
}

export interface PromoteDeps {
	run: Runner;
	appliedMigrationTag: (app: ReleaseApp) => Promise<string | null>;
	smoke: (env: SmokeEnv, overrides?: Record<string, string>) => Promise<CheckResult[]>;
	/** Resolves when every versioned /health reports its candidate (through the override, if set) */
	waitForVersions: (env: ReleaseEnv, wanted: Record<string, string>, override: boolean) => Promise<void>;
	/** Resolves when every host of the env answers over HTTPS (new custom domains need minutes for DNS + a certificate) */
	waitForHosts: (env: ReleaseEnv) => Promise<void>;
	/** Re-attaches each public hostname of `apps` that another worker owns (custom-domains.ts) */
	ensureDomains: (env: ReleaseEnv, apps: string[]) => Promise<void>;
	/** Extra upload args per app: the skew-protection mapping for the Next apps (none by default) */
	skewArgs?: (app: ReleaseApp, previous: string | null) => Promise<string[]>;
	/** Snapshot of the builds serving now (before 100%), checked after the promote (skew-check.ts) */
	captureBuilds?: (env: ReleaseEnv, apps: string[]) => Promise<BuildSnapshot[]>;
	/** `overrides` (worker -> candidate) reaches the candidates at 0%; without it, what serves 100% */
	checkSkew?: (env: ReleaseEnv, snapshots: BuildSnapshot[], overrides?: Record<string, string>) => Promise<CheckResult[]>;
	/** The Worker's workers.dev and preview URL setting (read after `triggers deploy`) */
	addressSetting?: (worker: string) => Promise<{ enabled?: unknown; previews_enabled?: unknown }>;
	/** The wait before an upload that Cloudflare failed is sent again */
	pause?: (ms: number) => Promise<void>;
	log: (line: string) => void;
}

/** An upload moves no traffic, so one that Cloudflare failed is sent again; anything else fails at once. */
async function uploadVersion(a: ReleaseApp, args: string[], { run, log, pause = sleep }: PromoteDeps): Promise<string> {
	for (let attempt = 1; ; attempt++) {
		try {
			return parseVersionId(run(a.cwd, ['versions', 'upload', ...args]));
		} catch (error) {
			const { message } = error as Error;
			if (attempt === UPLOAD_TRIES || !isCloudflareUploadFault(message)) throw error;
			log(`${a.worker}: Cloudflare failed upload ${attempt} of ${UPLOAD_TRIES}, sending it again\n${message}`);
			await pause(UPLOAD_PAUSE_MS);
		}
	}
}

// (plain fields: node's strip-only TypeScript has no parameter properties)
export class ReleaseError extends Error {
	readonly released: Released[];
	readonly rolledBack: boolean;
	constructor(message: string, released: Released[], rolledBack: boolean) {
		super(message);
		this.released = released;
		this.rolledBack = rolledBack;
	}
}

const failures = (results: CheckResult[]) => results.filter((r) => !r.ok).map((r) => `${r.name}: ${r.detail}`);

export async function promote(apps: ReleaseApp[], env: ReleaseEnv, message: string, deps: PromoteDeps): Promise<Released[]> {
	const { run, log } = deps;
	const released = new Map<string, Released>();
	const results = () => apps.flatMap((a) => released.get(a.app) ?? []);
	const plans: { a: ReleaseApp; previous: string | null; migrationTag: string | null; args: string[] }[] = [];

	// Preflight every Worker before any upload or deploy.
	for (const a of apps) {
		let previous: string | null;
		try {
			previous = currentVersion(run(a.cwd, ['deployments', 'status', '--json', ...a.configArgs]), a.worker);
		} catch (error) {
			if (!isMissingWorker((error as Error).message)) throw error;
			if (env === 'production') throw new Error(`${a.worker} does not exist in production; deploy it by hand once before releasing`);
			previous = null;
		}
		const applied = previous !== null && a.migrations.length > 0 ? await deps.appliedMigrationTag(a) : null;
		const migrationTag = pendingMigrationTag(a.worker, a.migrations, applied);
		const skew = (await deps.skewArgs?.(a, previous)) ?? [];
		const bundleArgs = a.bundle ? ['--no-bundle', a.bundle] : [];
		plans.push({ a, previous, migrationTag, args: [...a.configArgs, ...bundleArgs, ...skew] });
	}

	// 1. Upload gradual candidates, and create missing stage Workers.
	for (const { a, previous, migrationTag, args } of plans) {
		if (previous === null) {
			selectDiscoveryWriter(run, env, a.app, a.cwd, null);
			const candidate = parseVersionId(run(a.cwd, ['deploy', ...args, '--message', `${message} (bootstrap)`]));
			selectDiscoveryWriter(run, env, a.app, a.cwd, candidate);
			released.set(a.app, { app: a.app, worker: a.worker, previous, candidate });
			log(`${a.worker}: created with ${candidate} (bootstrap)`);
		} else if (migrationTag) {
			log(`${a.worker}: pending Durable Object migration ${migrationTag}; deploy after 0% smoke`);
		} else {
			const candidate = await uploadVersion(a, [...args, '--message', message], deps);
			released.set(a.app, { app: a.app, worker: a.worker, previous, candidate });
			log(`${a.worker}: uploaded ${candidate} (serving ${previous})`);
		}
	}
	const gradual = plans.filter(({ previous, migrationTag }) => previous !== null && migrationTag === null)
		.map(({ a }) => ({ a, r: released.get(a.app)! }));
	const migrating = plans.filter(({ previous, migrationTag }) => previous !== null && migrationTag !== null);
	const migrationAttempts: string[] = [];
	if (results().some((r) => r.previous === null)) {
		log('Bootstrapped workers: waiting for their custom domains to answer');
		await deps.waitForHosts(env);
	}
	// Every worker exists now. Before checking which version a host serves, make sure
	// the host is attached to this env's worker (a PR preview once took a prod domain).
	await deps.ensureDomains(env, apps.map((a) => a.app));

	// Every worker is attempted even if one rollback fails; the failures are reported together
	const rollback = (reason: string) => {
		log(`Rolling back: ${reason}`);
		const failed: string[] = [];
		// Reverse release order: front ends first, so a new front end never calls an old API
		for (const { r, a } of [...gradual].reverse()) {
			try {
				selectDiscoveryWriter(run, env, a.app, a.cwd, r.previous);
				run(a.cwd, ['rollback', r.previous!, '--name', a.worker, '-y', '--message', `auto-rollback: ${reason}`.slice(0, 100)]);
				log(`${a.worker}: rolled back to ${r.previous}`);
			} catch (error) {
				failed.push(`${a.worker}: ${(error as Error).message}`);
			}
		}
		if (failed.length) throw new ReleaseError(`${reason}; ROLLBACK FAILED: ${failed.join('; ')}`, results(), false);
	};
	const failRelease = (reason: string): never => {
		const migrationDetail = migrationAttempts.length
			? `; Durable Object migration deployment attempted for ${migrationAttempts.join(', ')}; check the applied tag and fix forward if applied`
			: '';
		rollback(reason + migrationDetail);
		throw new ReleaseError(reason + migrationDetail, results(), migrationAttempts.length === 0);
	};
	const versioned = (list: Released[]) =>
		Object.fromEntries(list.filter((r) => VERSIONED_HEALTH.some((v) => v.app === r.app)).map((r) => [r.app, r.candidate]));

	// What an open page uses now (the version at 100%), for the skew checks below
	let snapshots: BuildSnapshot[] = [];
	try {
		snapshots = (await deps.captureBuilds?.(env, plans.filter(({ previous }) => previous !== null).map(({ a }) => a.app))) ?? [];
	} catch (error) {
		log(`::warning::could not snapshot the serving builds, skew protection is not checked: ${(error as Error).message}`);
	}
	// Every smoke result is printed, passes too, so a green run shows what each check saw
	const smokeFailures = async (overrides?: Record<string, string>, label = overrides ? ' (candidate at 0%)' : '') => {
		const results = await deps.smoke(env, overrides);
		for (const r of results) log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${label}: ${r.detail}`);
		return failures(results);
	};
	const skewFailures = async (overrides?: Record<string, string>, builds = snapshots) => {
		const results = (await deps.checkSkew?.(env, builds, overrides)) ?? [];
		for (const r of results) log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${overrides ? ' (candidate at 0%)' : ''}: ${r.detail}`);
		return failures(results);
	};

	// 2. Candidates at 0%: reachable only through the override header
	try {
		for (const { r, a } of gradual) {
			run(a.cwd, ['versions', 'deploy', `${r.candidate}@0%`, `${r.previous}@100%`, ...a.configArgs, '-y', '--message', `${message} (0%)`]);
		}
		const overrides = Object.fromEntries(results().map((r) => [r.worker, r.candidate]));
		await deps.waitForVersions(env, versioned(gradual.map((p) => p.r)), true);
		const pre = await smokeFailures(overrides);
		if (pre.length) throw new Error(`pre-traffic smoke failed: ${pre.join('; ')}`);
		log('Pre-traffic smoke passed on the candidates');
		// The candidate must reach the version serving now before anyone moves to
		// it, or every open page breaks at 100% (v2026.11.10.4: 522 on the hop)
		const preSkew = await skewFailures(overrides, snapshots.filter((s) => !migrating.some(({ a }) => a.app === s.app)));
		if (preSkew.length) throw new Error(`skew protection check failed before traffic moved: ${preSkew.join('; ')}`);
		// Cloudflare must deploy the export and migration atomically. These workers
		// serve immediately, while the other candidates are still at 0%.
		for (const { a, previous, migrationTag, args } of migrating) {
			selectDiscoveryWriter(run, env, a.app, a.cwd, null);
			migrationAttempts.push(a.worker);
			const candidate = parseVersionId(run(a.cwd, ['deploy', ...args, '--message', `${message} (DO migration ${migrationTag})`]));
			selectDiscoveryWriter(run, env, a.app, a.cwd, candidate);
			released.set(a.app, { app: a.app, worker: a.worker, previous, candidate, migrationTag: migrationTag! });
			log(`${a.worker}: deployed ${candidate} with Durable Object migration ${migrationTag}; fix forward across this migration`);
		}
		if (migrating.length) {
			await deps.waitForVersions(env, versioned(results().filter((r) => r.migrationTag)), false);
			const postMigration = [...await smokeFailures(overrides, ' (after DO migration)'), ...await skewFailures(overrides)];
			if (postMigration.length) throw new Error(`post-migration smoke failed: ${postMigration.join('; ')}`);
		}
	} catch (error) {
		failRelease((error as Error).message);
	}

	// 3. 100% traffic, triggers (crons, custom domains, queue consumers), and the smoke a user would see
	try {
		for (const { r, a } of gradual) {
			selectDiscoveryWriter(run, env, a.app, a.cwd, r.candidate);
			run(a.cwd, ['versions', 'deploy', `${r.candidate}@100%`, ...a.configArgs, '-y', '--message', message]);
			run(a.cwd, ['triggers', 'deploy', ...a.configArgs]);
			// Information only: an unreadable setting never fails a release
			log(addressLine(a.worker, (await deps.addressSetting?.(a.worker).catch(() => null)) ?? null));
		}
		await deps.waitForVersions(env, versioned(results()), false);
		const post = await smokeFailures();
		if (post.length) throw new Error(`post-promote smoke failed: ${post.join('; ')}`);
		log('Promoted; smoke passed');
		// Pages opened before the promote must keep loading the old build's chunks.
		// Stage gates production, so there it fails the release; in production the
		// new version works for everyone who reloads, so it is a loud warning.
		// A probe error is a failure like any other: never a rollback in production (v2026.12.15.9)
		const skew = await skewFailures().catch((error: unknown) => [`the check stopped: ${error instanceof Error ? error.message : String(error)}`]);
		if (skew.length && env === 'stage') throw new Error(`skew protection check failed: ${skew.join('; ')}`);
		if (skew.length) log(`::warning::skew protection check failed in production (no rollback): ${skew.join('; ')}`);
	} catch (error) {
		failRelease((error as Error).message);
	}
	return results();
}

/** Polls each versioned /health until it answers with the wanted version (deployments take a few seconds to propagate). */
export async function waitForHosts(env: ReleaseEnv, timeoutMs = 20 * 60_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	for (const host of Object.values(HOSTS[env])) {
		for (;;) {
			try {
				await fetch(host, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
				break; // any HTTP answer: DNS and TLS are up
			} catch (error) {
				if (Date.now() > deadline) throw new Error(`${host} still unreachable after ${timeoutMs / 60_000} min: ${(error as Error).message}`);
				await new Promise((r) => setTimeout(r, 15_000));
			}
		}
	}
}

export async function waitForVersions(env: ReleaseEnv, wanted: Record<string, string>, override: boolean, timeoutMs = 120_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	for (const [app, version] of Object.entries(wanted)) {
		const { host } = VERSIONED_HEALTH.find((v) => v.app === app)!;
		const headers: Record<string, string> = { 'User-Agent': 'al-ummah-now-release' };
		if (override) headers['Cloudflare-Workers-Version-Overrides'] = `${WORKERS[env][app]}="${version}"`;
		let last = 'no response';
		for (;;) {
			try {
				const res = await fetch(`${HOSTS[env][host]}/health`, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
				const body = (await res.json()) as { deployment?: string };
				if (body.deployment === version) break;
				last = `HTTP ${res.status}, version ${body.deployment}`;
			} catch (error) {
				last = (error as Error).message;
			}
			if (Date.now() > deadline) throw new Error(`${app} did not serve ${version} within ${timeoutMs / 1000}s (last: ${last})`);
			await new Promise((r) => setTimeout(r, 3000));
		}
	}
}

/** A public page of each Next app, served by that app (admin's root redirects to sign-in) */
const SKEW_PAGES: Record<string, { host: 'web' | 'adminWeb'; path: string }> = {
	web: { host: 'web', path: '/en' },
	'admin-web': { host: 'adminWeb', path: '/access-denied' },
};

/** The skew-protection mapping for a Next app's upload; [] for the plain workers. */
export async function skewArgsFor(a: ReleaseApp, previous: string | null, log: (line: string) => void): Promise<string[]> {
	if (!SKEW_APPS.has(a.app)) return [];
	const deploymentId = readDeploymentId(join(a.cwd, '.open-next'));
	const mapping = previous === null ? { [deploymentId]: 'current' } : await computeMapping(createCfClient(), a.worker, deploymentId, previous);
	log(`${a.worker}: build ${deploymentId}; open pages of ${Object.keys(mapping).length - 1} older build(s) stay on their version`);
	return mappingVarArgs(mapping);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	const argv = process.argv.slice(2);
	const env = (argv[argv.indexOf('--env') + 1] ?? '') as ReleaseEnv;
	if (env !== 'stage' && env !== 'production') {
		process.stderr.write('usage: promote.ts --env stage|production [--message <text>] [--only app,app]\n');
		process.exit(2);
	}
	const message = argv.includes('--message') ? argv[argv.indexOf('--message') + 1] : `release ${process.env.GITHUB_SHA?.slice(0, 7) ?? 'local'}`;
	const only = argv.includes('--only') ? argv[argv.indexOf('--only') + 1].split(',') : null;
	const root = fileURLToPath(new URL('../..', import.meta.url));
	const log = (line: string) => process.stdout.write(`${line}\n`);
	const writeResult = (result: object) => writeFileSync(join(root, 'release-result.json'), JSON.stringify(result, null, 2));
	const apps = releaseApps(root, env).filter((a) => !only || only.includes(a.app));
	try {
		const released = await promote(apps, env, message, {
			run: runWrangler,
			appliedMigrationTag: (a) => readAppliedMigrationTag(createCfClient(), a.worker),
			smoke: (e, overrides) => runSmoke({ env: e, overrides }),
			waitForVersions,
			waitForHosts,
			addressSetting: (worker) => createCfClient().request('GET', `/workers/scripts/${worker}/subdomain`),
			ensureDomains: async (e, list) => void (await ensureCustomDomains(createCfClient(), expectedDomains(e, list), log, attachWhenMissing(e))),
			skewArgs: (a, previous) => skewArgsFor(a, previous, log),
			captureBuilds: async (e, list) => {
				const pages = Object.entries(SKEW_PAGES).filter(([app]) => list.includes(app));
				const reachable: [string, (typeof SKEW_PAGES)[string]][] = [];
				for (const [app, page] of pages) {
					const worker = WORKERS[e][app];
					const stranded = await strandedPreviewDomain(createCfClient(), worker);
					if (stranded) {
						// First release after an account move: the old build lives on the old account's workers.dev
						log(`${worker}: the serving version was deployed under ${stranded}.workers.dev (before the account move); its open pages reload once, so its build is not checked`);
						continue;
					}
					reachable.push([app, page]);
				}
				return Promise.all(reachable.map(([app, page]) => captureBuild(app, `${HOSTS[e][page.host]}${page.path}`)));
			},
			checkSkew: async (e, snapshots, overrides) =>
				Promise.all(
					snapshots.map((s) => {
						const worker = WORKERS[e][s.app];
						const version = overrides?.[worker];
						return checkOldBuildServed(s, fetch, 8, OLD_BUILD_RETRY, version ? { 'Cloudflare-Workers-Version-Overrides': `${worker}="${version}"`, [RELEASE_CHECK_HEADER]: version } : {});
					})
				),
			log,
		});
		writeResult({ env, status: 'promoted', released });
	} catch (error) {
		const released = error instanceof ReleaseError ? error.released : [];
		writeResult({ env, status: error instanceof ReleaseError && error.rolledBack ? 'rolled-back' : 'failed', error: (error as Error).message, released });
		process.stderr.write(`Release failed: ${(error as Error).message}\n`);
		process.exit(1);
	}
}
