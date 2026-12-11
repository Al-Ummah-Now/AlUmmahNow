/**
 * Direct Wrangler deploy wrapper for discovery visibility writers (`api-videos`, `admin-api`):
 * fences previous writer readiness proofs before deploying and records the deployed version
 * as the new rollout target after deploying, matching `scripts/release/promote.ts`.
 *
 *   node --experimental-strip-types --no-warnings ../../scripts/release/deploy-discovery-writer.ts \
 *     --env production --app api-videos [-- --config wrangler.qa.jsonc]
 */
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { parseVersionId, runWrangler, selectDiscoveryWriter, type DiscoveryWriterEnv, type Runner } from './promote.ts';

export type DiscoveryWriterApp = 'api-videos' | 'admin-api';

export function deployDiscoveryWriter(
	run: Runner,
	env: DiscoveryWriterEnv,
	app: DiscoveryWriterApp,
	cwd: string,
	deployArgs: string[] = [],
): { version: string; output: string } {
	selectDiscoveryWriter(run, env, app, cwd, null);
	const output = run(cwd, ['deploy', ...deployArgs]);
	const version = parseVersionId(output);
	selectDiscoveryWriter(run, env, app, cwd, version);
	return { version, output };
}

export function parseDeployWriterArgs(argv: string[]): { env: DiscoveryWriterEnv; app: DiscoveryWriterApp; deployArgs: string[] } {
	let env: string | undefined;
	let app: string | undefined;
	const deployArgs: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === '--') {
			deployArgs.push(...argv.slice(i + 1));
			break;
		}
		if (arg === '--env') env = argv[++i];
		else if (arg === '--app') app = argv[++i];
		else throw new Error(`unknown argument: ${arg}`);
	}
	if (env !== 'production' && env !== 'stage' && env !== 'qa') {
		throw new Error(`--env must be production, stage, or qa (got ${env ?? 'none'})`);
	}
	if (app !== 'api-videos' && app !== 'admin-api') {
		throw new Error(`--app must be api-videos or admin-api (got ${app ?? 'none'})`);
	}
	return { env, app, deployArgs };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	const { env, app, deployArgs } = parseDeployWriterArgs(process.argv.slice(2));
	const { output } = deployDiscoveryWriter(runWrangler, env, app, process.cwd(), deployArgs);
	if (output) process.stdout.write(output.endsWith('\n') ? output : `${output}\n`);
}
