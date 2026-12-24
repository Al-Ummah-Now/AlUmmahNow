/**
 * Live secrets check (release pipeline pre-promote gate).
 *
 *   node --experimental-strip-types scripts/release/check-secrets.ts --live [--env production|qa|stage] [--json]
 *
 * For every Worker x env in secrets-manifest.ts, against what is DEPLOYED:
 *   - the Worker exists
 *   - every required secret is bound (worker secret or Secrets Store), and every
 *     Secrets Store binding points at a secret that exists and is active. A secret
 *     the deployed Worker does not have yet passes when this commit's own config
 *     (apps.ts configPath; wrangler.qa.jsonc for QA) binds it to an active Secrets Store secret: the promote
 *     that follows adds it, so the first release of a new binding is not blocked.
 *   - no forbidden (test-only) secret is bound
 *   - every client id the Worker uses (deployed var or fixed in code) exists and is
 *     enabled in that env's auth D1 `oauth_clients`
 * Prints names and client ids only, never values. Exits 1 if anything fails.
 *
 * It contacts the live accounts, production too, so outside GitHub Actions it stops unless `--live` is given.
 *
 * Needs CLOUDFLARE_API_TOKEN with Workers Scripts:Read, D1:Read and Secrets Store:Read
 * (locally, `wrangler login` is enough). Same file in AlUmmahNow and AlUmmahNowAuth;
 * only secrets-manifest.ts differs.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { APPS } from './apps.ts';
import { parseJsonc } from './jsonc.ts';
import { resolveEnv, type WranglerConfig } from './wrangler-config.ts';
import { createCfClient, d1Query, getWorkerBindings, type CfClient, type WorkerBinding } from './cf-api.ts';
import { AUTH_DBS, SECRETS_MANIFEST, type EnvName, type WorkerSecrets } from './secrets-manifest.ts';

export interface Finding {
	app: string;
	env: EnvName;
	worker: string;
	ok: boolean;
	check: string;
	detail?: string;
}

interface StoreSecret {
	name: string;
	status?: string;
}

export interface Deps {
	bindings(worker: string): Promise<WorkerBinding[] | null>;
	storeSecrets(storeId: string): Promise<StoreSecret[]>;
	clientIds(databaseId: string, ids: string[]): Promise<Map<string, boolean>>;
	/** The Secrets Store binding the release's config declares for this Worker, if any. */
	declared?(entry: WorkerSecrets, name: string): Promise<{ store_id: string; secret_name: string } | null>;
	/** A plain var the release's config sets for this Worker, if any (a client id var before the first deploy). */
	declaredVar?(entry: WorkerSecrets, name: string): Promise<string | null>;
}

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

/**
 * Secrets Store binding `name` in the config this commit deploys: apps.ts configPath
 * for production and stage, `<app dir>/wrangler.qa.jsonc` (top level) for QA.
 */
export function declaredInConfig(entry: WorkerSecrets, name: string, root = ROOT): { store_id: string; secret_name: string } | null {
	const config = releaseConfig(entry, root);
	const list = (config?.secrets_store_secrets ?? []) as { binding: string; store_id: string; secret_name: string }[];
	const hit = list.find((b) => b.binding === name);
	return hit ? { store_id: hit.store_id, secret_name: hit.secret_name } : null;
}

/** Plain var `name` in the config this commit deploys (same files as declaredInConfig). */
export function declaredVarInConfig(entry: WorkerSecrets, name: string, root = ROOT): string | null {
	const value = (releaseConfig(entry, root)?.vars as Record<string, unknown> | undefined)?.[name];
	return typeof value === 'string' && value ? value : null;
}

/** The env's resolved config this commit deploys for the entry's Worker, or null. */
function releaseConfig(entry: WorkerSecrets, root: string): WranglerConfig | null {
	const rule = APPS.find((a) => a.app === entry.app);
	if (!rule) return null;
	const envRule = entry.env === 'production' ? rule.production : entry.env === 'stage' ? rule.stage : { env: null };
	if (!envRule) return null;
	const path = entry.env === 'qa' ? `${rule.dir}/wrangler.qa.jsonc` : rule.configPath;
	try {
		const config = parseJsonc(readFileSync(resolve(root, path), 'utf8')) as WranglerConfig;
		return resolveEnv(config, envRule.env).config as WranglerConfig;
	} catch {
		return null;
	}
}

export function liveDeps(cf: CfClient): Deps {
	const storeCache = new Map<string, Promise<StoreSecret[]>>();
	return {
		bindings: (worker) => getWorkerBindings(cf, worker),
		storeSecrets(storeId) {
			if (!storeCache.has(storeId)) {
				storeCache.set(storeId, cf.request<StoreSecret[]>('GET', `/secrets_store/stores/${storeId}/secrets?per_page=100`));
			}
			return storeCache.get(storeId)!;
		},
		async clientIds(databaseId, ids) {
			const rows = await d1Query<{ id: string; enabled: number }>(
				cf,
				databaseId,
				`SELECT id, enabled FROM oauth_clients WHERE id IN (${ids.map(() => '?').join(',')})`,
				ids
			);
			return new Map(rows.map((r) => [r.id, r.enabled === 1]));
		},
		declared: async (entry, name) => declaredInConfig(entry, name),
		declaredVar: async (entry, name) => declaredVarInConfig(entry, name),
	};
}

export async function checkWorker(entry: WorkerSecrets, deps: Deps): Promise<Finding[]> {
	const base = { app: entry.app, env: entry.env, worker: entry.worker };
	const out: Finding[] = [];
	const deployed = await deps.bindings(entry.worker);
	// A new worker (never deployed) passes when this commit's config binds every required secret:
	// its first deploy creates it, and the secrets are checked below against what the config binds
	const firstDeploy = !deployed && (entry.required ?? []).length > 0 && !!deps.declared
		&& (await Promise.all((entry.required ?? []).map((r) => deps.declared!(entry, r.name)))).every(Boolean);
	if (!deployed && !firstDeploy) return [{ ...base, ok: false, check: 'worker exists', detail: 'not deployed' }];
	out.push({ ...base, ok: true, check: 'worker exists', ...(firstDeploy ? { detail: 'not deployed yet; its first deploy creates it' } : {}) });
	const bindings = deployed ?? [];

	for (const req of entry.required ?? []) {
		const b = bindings.find((x) => x.name === req.name);
		const check = `secret ${req.name}`;
		if (!b) {
			const next = (await deps.declared?.(entry, req.name)) ?? null;
			if (next) {
				const s = (await deps.storeSecrets(next.store_id)).find((x) => x.name === next.secret_name);
				// A secret ensure-resources creates before the deploy (a placeholder) need not exist yet
				const pending = !s && req.createdOnDeploy === true;
				const ok = pending || (!!s && (s.status ?? 'active') === 'active');
				const state = pending ? ', created as a placeholder by ensure-resources before the deploy' : ok ? '' : s ? ` (${s.status})` : ', which does not exist';
				out.push({ ...base, ok, check, detail: `not deployed yet; this release binds Secrets Store ${next.secret_name}${state}` });
			} else {
				out.push({ ...base, ok: false, check, detail: `missing (${req.purpose})` });
			}
		} else if (b.type === 'secret_text') {
			out.push({ ...base, ok: true, check, detail: 'worker secret' });
		} else if (b.type === 'secrets_store_secret') {
			const secrets = await deps.storeSecrets(b.store_id ?? '');
			const s = secrets.find((x) => x.name === b.secret_name);
			const ok = !!s && (s.status ?? 'active') === 'active';
			out.push({ ...base, ok, check, detail: `Secrets Store ${b.secret_name}${ok ? '' : s ? ` is ${s.status}` : ' does not exist'}` });
		} else {
			out.push({ ...base, ok: false, check, detail: `bound as ${b.type}, not a secret` });
		}
	}

	for (const name of entry.forbidden ?? []) {
		if (bindings.some((x) => x.name === name)) out.push({ ...base, ok: false, check: `forbidden ${name}`, detail: 'test-only secret bound here' });
	}

	const ids: { id: string; source: string }[] = [];
	for (const v of entry.clientIdVars ?? []) {
		const value = bindings.find((x) => x.name === v.name && x.type === 'plain_text')?.text;
		// Not deployed yet: the id its first deploy sets must already exist in auth D1
		const next = !value && firstDeploy ? await deps.declaredVar?.(entry, v.name) : null;
		if (value) ids.push({ id: value, source: `var ${v.name}` });
		else if (next) ids.push({ id: next, source: `var ${v.name}, set by this release` });
		else if (v.required) out.push({ ...base, ok: false, check: `client var ${v.name}`, detail: firstDeploy ? 'not set in the config this release deploys' : 'not set on the deployed Worker' });
	}
	for (const id of entry.fixedClientIds ?? []) ids.push({ id, source: 'fixed in code' });

	if (ids.length > 0) {
		const db = AUTH_DBS[entry.env];
		const found = await deps.clientIds(db, [...new Set(ids.map((x) => x.id))]);
		for (const { id, source } of ids) {
			const enabled = found.get(id);
			out.push({
				...base,
				ok: enabled === true,
				check: `client ${id} (${source})`,
				detail: enabled === undefined ? `not in ${entry.env} auth D1` : enabled ? `in ${entry.env} auth D1` : 'disabled',
			});
		}
	}
	return out;
}

export async function runSecretsCheck(env: EnvName | undefined, deps: Deps): Promise<Finding[]> {
	const entries = SECRETS_MANIFEST.filter((e) => !env || e.env === env);
	return (await Promise.all(entries.map((e) => checkWorker(e, deps)))).flat();
}

/** GitHub Actions runs it as a release gate. Anywhere else, someone may take it for a local check: they must say so. */
export function mayContactLive(live: boolean, env: Record<string, string | undefined>): boolean {
	return live || env.GITHUB_ACTIONS === 'true';
}

function parse(argv: string[]): { env?: EnvName; json: boolean; live: boolean } {
	const out: { env?: EnvName; json: boolean; live: boolean } = { json: false, live: false };
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === '--env') out.env = argv[++i] as EnvName;
		else if (argv[i] === '--json') out.json = true;
		else if (argv[i] === '--live') out.live = true;
		else throw new Error(`Unknown flag ${argv[i]}`);
	}
	if (out.env && !(out.env in AUTH_DBS)) throw new Error(`--env must be one of ${Object.keys(AUTH_DBS).join(', ')}`);
	return out;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	try {
		const args = parse(process.argv.slice(2));
		if (!mayContactLive(args.live, process.env)) {
			throw new Error(`stopped, nothing was sent. This is not a local check: it reads the live Cloudflare accounts (${args.env ?? 'production, stage and qa'}). To run it anyway, add --live.`);
		}
		const findings = await runSecretsCheck(args.env, liveDeps(createCfClient()));
		const failed = findings.filter((f) => !f.ok);
		if (args.json) {
			process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, findings }, null, 2)}\n`);
		} else {
			for (const f of findings) {
				process.stdout.write(`${f.ok ? 'ok  ' : 'FAIL'}  ${f.env.padEnd(10)} ${f.app.padEnd(16)} ${f.check}${f.detail ? ` — ${f.detail}` : ''}\n`);
			}
			process.stdout.write(`\n${failed.length === 0 ? 'Secrets check passed' : `Secrets check failed: ${failed.length} problem(s)`} (${findings.length} checks).\n`);
		}
		if (failed.length > 0) process.exit(1);
	} catch (error) {
		console.error(`check-secrets: ${error instanceof Error ? error.message : String(error)}`);
		process.exit(2);
	}
}
