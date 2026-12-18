/**
 * Deletes E2E run accounts (e2e+<run>-<attempt>-<name>@e2e.alummahnow.net) from
 * the auth server: soft delete + immediate purge through its QA/stage-only route
 * POST /test/run-users/delete/:email (AlUmmahNowAuth routes/test-run-users.ts).
 * Only accounts the run provisioning path created can be deleted there.
 *
 *   # a job's own accounts (the workflow's always() step), from E2E_RUN_USERS_FILE
 *   node --experimental-strip-types scripts/e2e/teardown-run-users.ts --auth-url <url> --file <file> [--file <file>]
 *   # the sweeper: every run account older than 24 hours (crashed or killed runners)
 *   node --experimental-strip-types scripts/e2e/teardown-run-users.ts --auth-url <url> --stale-hours 24 --strict
 *   # the minutes a workflow step needs to delete the accounts in the files (prints a number, deletes nothing)
 *   node --experimental-strip-types scripts/e2e/teardown-run-users.ts --auth-url <url> --file <file> --step-minutes
 *
 * Deletes run CONCURRENCY at a time, each request bounded by REQUEST_TIMEOUT_MS. One delete
 * takes 4-5 s on stage (the auth purge): one at a time, a release run's accounts outlasted the
 * step's 5-minute timeout (v2026.11.12.7, #1073).
 *
 * Content the accounts owned is removed before this by the suite itself (web:
 * e2e/cleanup-test-content.ts --run-users) or, for leftovers, by the QA cleanup.
 * Needs E2E_CODE_SINK_SECRET and TEST_PROMOTE_SECRET; never prints them.
 * Refuses any host but QA or stage auth. Exit code: 0 unless --strict and
 * something could not be deleted.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRunUserEmail, parseRunUsers } from '../../apps/web/e2e/test-utils/run-users.ts';

export const ALLOWED_AUTH_HOSTS = new Set(['auth.qa.alummahnow.net', 'auth.stage.alummahnow.net']);

export interface Args {
	authUrl: string;
	files: string[];
	staleHours: number | null;
	strict: boolean;
	/** Print the step timeout for the files' accounts (stepMinutes) and delete nothing */
	stepMinutes: boolean;
}

export function parseArgs(argv: string[]): Args {
	const args: Args = { authUrl: '', files: [], staleHours: null, strict: false, stepMinutes: false };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === '--auth-url') args.authUrl = argv[++i] ?? '';
		else if (a === '--file') args.files.push(argv[++i] ?? '');
		else if (a === '--stale-hours') {
			const h = Number(argv[++i]);
			if (!Number.isFinite(h) || h < 1) throw new Error('--stale-hours needs a number >= 1');
			args.staleHours = h;
		} else if (a === '--strict') args.strict = true;
		else if (a === '--step-minutes') args.stepMinutes = true;
		else throw new Error(`unknown argument ${a}`);
	}
	assertAuthUrl(args.authUrl);
	if (!args.files.length && args.staleHours === null) throw new Error('pass --file <file> and/or --stale-hours <n>');
	if (args.stepMinutes && !args.files.length) throw new Error('--step-minutes needs --file <file>');
	return args;
}

/** The local E2E stack's issuer (scripts/local-stack: a throwaway Auth with local data only). */
export const LOCAL_STACK_AUTH = new Set(['http://localhost:3301', 'http://127.0.0.1:3301']);

export function assertAuthUrl(url: string): void {
	let host = '';
	try {
		const u = new URL(url);
		if (LOCAL_STACK_AUTH.has(u.origin)) return;
		if (u.protocol !== 'https:') throw new Error('not https');
		host = u.host;
	} catch {
		throw new Error(`--auth-url must be an https URL, got ${JSON.stringify(url)}`);
	}
	if (!ALLOWED_AUTH_HOSTS.has(host)) throw new Error(`refusing ${host}: only QA and stage auth hosts are allowed`);
}

export type Outcome = 'deleted' | 'absent' | 'unavailable' | 'failed';

interface Deps {
	fetch: typeof fetch;
	sleep: (ms: number) => Promise<void>;
	log: (line: string) => void;
	/** Per-request timeout (default REQUEST_TIMEOUT_MS) */
	requestTimeoutMs?: number;
	/** Deletes at once (default CONCURRENCY) */
	concurrency?: number;
}

/** Deletes at once: the auth route purges one account per request; a few in parallel stay under its rate limit. */
export const CONCURRENCY = 4;
/** One request at most; a hung request is retried like a dropped one. */
export const REQUEST_TIMEOUT_MS = 30_000;
/** Seconds one account may take in a lane (4-5 s measured on stage, room for a retry). */
export const SECONDS_PER_ACCOUNT = 15;
/** The shortest step timeout (the step's old fixed timeout). */
export const MIN_STEP_MINUTES = 5;

/** A workflow step's timeout for deleting `accounts` accounts CONCURRENCY at a time, plus 2 minutes for start-up and a slow tail. */
export function stepMinutes(accounts: number, concurrency = CONCURRENCY): number {
	const lanes = Math.max(1, concurrency);
	return Math.max(MIN_STEP_MINUTES, 2 + Math.ceil((Math.ceil(accounts / lanes) * SECONDS_PER_ACCOUNT) / 60));
}

/** Runs `work` on every item, at most `limit` at a time, in order of the items. */
export async function inPool<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
	let next = 0;
	const lane = async () => {
		while (next < items.length) await work(items[next++]);
	};
	await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, lane));
}

function headers(env: NodeJS.ProcessEnv): Record<string, string> {
	const sink = env.E2E_CODE_SINK_SECRET;
	const promote = env.TEST_PROMOTE_SECRET;
	if (!sink || !promote) throw new Error('E2E_CODE_SINK_SECRET and TEST_PROMOTE_SECRET are required');
	return { 'X-E2E-Secret': sink, 'X-Test-Secret': promote, 'User-Agent': 'al-ummah-e2e-teardown' };
}

/** Deletes one account; retries rate limits and transient errors. */
export async function deleteRunUser(authUrl: string, email: string, env: NodeJS.ProcessEnv, deps: Deps): Promise<Outcome> {
	if (!isRunUserEmail(email)) throw new Error(`not a run account: ${email}`);
	const url = `${authUrl.replace(/\/$/, '')}/test/run-users/delete/${encodeURIComponent(email)}`;
	for (let attempt = 1; attempt <= 5; attempt++) {
		let status = 0;
		let body: { found?: number; purged?: number; error?: string } = {};
		// A plain (ref'd) timer, not AbortSignal.timeout: Node unrefs that one, so a request that
		// never answers left nothing keeping the process alive and the run ended mid-retry
		const abort = new AbortController();
		const timer = setTimeout(() => abort.abort(new Error(`no answer within ${deps.requestTimeoutMs ?? REQUEST_TIMEOUT_MS} ms`)), deps.requestTimeoutMs ?? REQUEST_TIMEOUT_MS);
		try {
			const res = await deps.fetch(url, { method: 'POST', headers: headers(env), signal: abort.signal });
			if (isMaintenanceResponse(res)) throw new MaintenanceActiveError('maintenance is active');
			status = res.status;
			body = (await res.json().catch(() => ({}))) as typeof body;
			if (status === 429) {
				await deps.sleep(Number(res.headers.get('Retry-After') ?? '60') * 1000);
				continue;
			}
		} catch (error) {
			if (error instanceof MaintenanceActiveError) throw error;
			deps.log(`::warning::${email}: ${(error as Error).message} (attempt ${attempt})`);
			await deps.sleep(2000 * attempt);
			continue;
		} finally {
			clearTimeout(timer);
		}
		if (status === 200) return body.found ? 'deleted' : 'absent';
		// The route is missing: the auth deployment predates it or run-account support is off
		if (status === 404) return 'unavailable';
		if (status >= 500) {
			await deps.sleep(2000 * attempt);
			continue;
		}
		deps.log(`::warning::${email}: auth answered ${status} ${body.error ?? ''}`.trim());
		return 'failed';
	}
	return 'failed';
}

export async function isMaintenanceActive(authUrl: string, deps: Pick<Deps, 'fetch'>): Promise<boolean> {
	try {
		const res = await deps.fetch(`${authUrl.replace(/\/$/, '')}/public/maintenance`, { cache: 'no-store' });
		if (!res.ok) return false;
		const body = (await res.json().catch(() => null)) as { active?: boolean } | null;
		return body?.active === true;
	} catch {
		return false;
	}
}

class MaintenanceActiveError extends Error {}

function isMaintenanceResponse(res: Response): boolean {
	return res.status === 503 && res.headers.get('x-error-expected') === 'maintenance';
}

export async function listStale(authUrl: string, hours: number, env: NodeJS.ProcessEnv, deps: Deps): Promise<string[] | null> {
	const res = await deps.fetch(`${authUrl.replace(/\/$/, '')}/test/run-users/stale?hours=${hours}`, { headers: headers(env) });
	if (res.status === 404) return null;
	if (isMaintenanceResponse(res)) throw new MaintenanceActiveError('maintenance is active');
	if (!res.ok) throw new Error(`listing stale run accounts failed: ${res.status}`);
	const body = (await res.json()) as { emails?: string[] };
	return (body.emails ?? []).filter(isRunUserEmail);
}

/** The auth server's stale listing returns at most this many addresses (#929, #1067). */
export const STALE_PAGE = 200;
/** Stale listings per run at most. */
export const STALE_MAX_PASSES = 100;

/** The run accounts recorded in the files, once each. */
export function recordedRunUsers(files: string[], log: (line: string) => void): Set<string> {
	const emails = new Set<string>();
	for (const file of files) {
		if (!existsSync(file)) {
			log(`[teardown] ${file} does not exist: this job registered no run accounts`);
			continue;
		}
		for (const e of parseRunUsers(readFileSync(file, 'utf8'))) emails.add(e);
	}
	return emails;
}

export async function run(args: Args, env: NodeJS.ProcessEnv, deps: Deps): Promise<Record<Outcome, number>> {
	const counts: Record<Outcome, number> = { deleted: 0, absent: 0, unavailable: 0, failed: 0 };
	const emails = recordedRunUsers(args.files, deps.log);
	let stale: string[] | null = null;
	try {
		if (args.staleHours !== null) {
			stale = await listStale(args.authUrl, args.staleHours, env, deps);
			if (stale === null) deps.log('::warning::the auth server has no /test/run-users/stale route here');
			for (const e of stale ?? []) emails.add(e);
		}
		const done = new Set<string>();
		const deleteAll = async (list: Iterable<string>) => {
			const todo = [...list].filter((email) => !done.has(email));
			for (const email of todo) done.add(email);
			await inPool(todo, deps.concurrency ?? CONCURRENCY, async (email) => {
				const outcome = await deleteRunUser(args.authUrl, email, env, deps);
				counts[outcome]++;
				deps.log(`[teardown] ${email}: ${outcome}`);
			});
		};
		await deleteAll(emails);
		// A full listing means more are waiting: list again until one is not full or
		// brings nothing new. At one listing per 6 h the backlog only grew (8,244 live
		// run accounts on QA on 2026-11-12, holding ~2,100 Bunny test videos).
		for (let pass = 2; args.staleHours !== null && stale && stale.length >= STALE_PAGE && pass <= STALE_MAX_PASSES; pass++) {
			stale = await listStale(args.authUrl, args.staleHours, env, deps);
			const fresh = (stale ?? []).filter((e) => !done.has(e));
			if (!fresh.length) break;
			deps.log(`[teardown] stale pass ${pass}: ${fresh.length} run account(s)`);
			await deleteAll(fresh);
		}
		deps.log(`[teardown] ${done.size} run account(s): ${JSON.stringify(counts)}`);
		if (counts.unavailable) deps.log(`::warning::${counts.unavailable} run account(s) not deleted: the auth server has no run-account teardown route (left for the sweeper)`);
		if (counts.failed) deps.log(`::warning::${counts.failed} run account(s) could not be deleted`);
		return counts;
	} catch (error) {
		if (error instanceof MaintenanceActiveError) {
			deps.log(`[teardown] maintenance is active on ${args.authUrl}; stopping sweep`);
			return counts;
		}
		throw error;
	}
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	const deps: Deps = {
		fetch,
		sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
		log: (line) => process.stdout.write(`${line}\n`),
	};
	(async () => {
		const args = parseArgs(process.argv.slice(2));
		if (args.stepMinutes) {
			process.stdout.write(`${stepMinutes(recordedRunUsers(args.files, () => undefined).size)}\n`);
			return;
		}
		if (args.staleHours !== null && !args.files.length && (await isMaintenanceActive(args.authUrl, deps))) {
			deps.log(`[teardown] maintenance is active on ${args.authUrl}; skipping sweep`);
			return;
		}
		const counts = await run(args, process.env, deps);
		if (args.strict && (counts.failed || counts.unavailable)) process.exit(1);
	})().catch((error) => {
		process.stderr.write(`teardown-run-users: ${(error as Error).message}\n`);
		process.exit(1);
	});
}
