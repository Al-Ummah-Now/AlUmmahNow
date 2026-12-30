/**
 * Applies the D1 migrations of a release env, before its candidates are uploaded.
 * Migrations are expand-only (pnpm check:migrations), so the version still serving
 * keeps working and a rollback never has to undo them. Stage runs first in every
 * release, so each migration is rehearsed there before it reaches production.
 *
 * Afterwards it prints where each database runs (docs/operations/page-speed.md): one trivial read each, which never
 * fails the release.
 *
 *   node --experimental-strip-types scripts/release/d1-migrate.ts --env stage|production [--dry-run]
 */
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ReleaseEnv } from './promote.ts';

/** Each database is migrated from the one app whose config sets its migrations_dir. */
export const DATABASES = [
	{ app: 'api-videos', database: 'al-ummah-now-search' },
	{ app: 'processor', database: 'al-ummah-now-notifications' },
	{ app: 'admin-api', database: 'al-ummah-now-reports' },
	// Platform analytics rollups (docs/admin/LIVE_OPS.md); admin-api reads them
	{ app: 'cost-monitor', database: 'al-ummah-now-costs' },
	// Public status page (docs/status-page/README.md); admin-api writes its incidents
	{ app: 'status', database: 'al-ummah-now-status' },
] as const;

export function migrateCommands(env: ReleaseEnv): { app: string; argv: string[] }[] {
	return DATABASES.map(({ app, database }) => ({
		app,
		argv: ['d1', 'migrations', 'apply', env === 'stage' ? `${database}-stage` : database, '--remote', '-c', 'wrangler.jsonc', ...(env === 'stage' ? ['--env', 'stage'] : [])],
	}));
}

/** "WNAM" and "DFW" from the answer of `wrangler d1 execute --json`; "unknown" for anything else. */
export function databasePlace(output: string): string {
	try {
		const meta = (JSON.parse(output.slice(output.indexOf('['))) as { meta?: Record<string, unknown> }[])[0]?.meta;
		const [colo, region] = [meta?.served_by_colo, meta?.served_by_region].map((v) => (typeof v === 'string' && /^[A-Z]{2,5}$/.test(v) ? v : 'unknown'));
		return `${colo} (region ${region})`;
	} catch {
		return 'unknown';
	}
}

/** The read whose answer says where a database runs, from the arguments of its migration. */
export const placeCommand = (migrate: string[]): string[] => ['d1', 'execute', ...migrate.slice(3), '--json', '--command', 'SELECT 1'];

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	const argv = process.argv.slice(2);
	const env = argv[argv.indexOf('--env') + 1];
	if (env !== 'stage' && env !== 'production') {
		process.stderr.write('usage: d1-migrate.ts --env stage|production [--dry-run]\n');
		process.exit(2);
	}
	const root = fileURLToPath(new URL('../..', import.meta.url));
	for (const { app, argv: args } of migrateCommands(env)) {
		process.stdout.write(`\n== ${app}: wrangler ${args.join(' ')}\n`);
		if (argv.includes('--dry-run')) continue;
		execFileSync('npx', ['wrangler', ...args], { cwd: join(root, 'apps', app), stdio: 'inherit', env: { ...process.env, CI: 'true' } });
	}
	if (!argv.includes('--dry-run')) {
		process.stdout.write('\n== where the databases run\n');
		for (const { app, argv: args } of migrateCommands(env)) {
			let place = 'unknown';
			try {
				place = databasePlace(execFileSync('npx', ['wrangler', ...placeCommand(args)], { cwd: join(root, 'apps', app), encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, CI: 'true' } }));
			} catch {
				// Only a note for the log: the migrations above went through
			}
			process.stdout.write(`${args[3]}: ${place}\n`);
		}
	}
}
