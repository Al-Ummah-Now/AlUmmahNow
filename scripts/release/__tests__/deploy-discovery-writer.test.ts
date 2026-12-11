import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { deployDiscoveryWriter, parseDeployWriterArgs } from '../deploy-discovery-writer.ts';
import type { Runner } from '../promote.ts';

const ROOT = resolve(import.meta.dirname, '../../..');

describe('deployDiscoveryWriter', () => {
	it('fences previous readiness proofs before wrangler deploy and selects the new version after deploy', () => {
		const calls: { cwd: string; args: string[]; input?: string }[] = [];
		const deployedId = '11111111-2222-3333-4444-555555555555';
		const run: Runner = (cwd, args, input) => {
			calls.push({ cwd, args, input });
			if (args[0] === 'deploy') return `Uploaded worker\nCurrent Version ID: ${deployedId}\n`;
			return '';
		};

		const result = deployDiscoveryWriter(run, 'production', 'admin-api', '/repo/apps/admin-api');
		assert.equal(result.version, deployedId);
		assert.equal(calls.length, 3);
		assert.deepEqual(calls[0].args, ['r2', 'object', 'put', 'global-settings/discovery/visibility/v1/target/admin-api', '--pipe', '--remote']);
		const fence = JSON.parse(calls[0].input!);
		assert.equal(fence.version, null);
		assert.equal(typeof fence.rollout, 'string');

		assert.deepEqual(calls[1].args, ['deploy']);

		assert.deepEqual(calls[2].args, ['r2', 'object', 'put', 'global-settings/discovery/visibility/v1/target/admin-api', '--pipe', '--remote']);
		const selected = JSON.parse(calls[2].input!);
		assert.equal(selected.version, deployedId);
		assert.notEqual(selected.rollout, fence.rollout);
	});

	it('uses global-settings-qa and forwards extra wrangler deploy flags for QA', () => {
		const calls: { args: string[]; input?: string }[] = [];
		const deployedId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
		const run: Runner = (_cwd, args, input) => {
			calls.push({ args, input });
			return args[0] === 'deploy' ? `Current Version ID: ${deployedId}\n` : '';
		};

		deployDiscoveryWriter(run, 'qa', 'api-videos', '/repo/apps/api-videos', ['--config', 'wrangler.qa.jsonc']);
		assert.equal(calls[0].args[3], 'global-settings-qa/discovery/visibility/v1/target/api-videos');
		assert.deepEqual(calls[1].args, ['deploy', '--config', 'wrangler.qa.jsonc']);
		assert.equal(JSON.parse(calls[2].input!).version, deployedId);
	});

	it('leaves the writer target fenced at null when wrangler deploy fails', () => {
		const calls: { args: string[]; input?: string }[] = [];
		const run: Runner = (_cwd, args, input) => {
			calls.push({ args, input });
			if (args[0] === 'deploy') throw new Error('deploy failed');
			return '';
		};

		assert.throws(() => deployDiscoveryWriter(run, 'production', 'api-videos', '/repo/apps/api-videos'), /deploy failed/);
		assert.equal(calls.length, 2);
		assert.equal(JSON.parse(calls[0].input!).version, null);
	});

	it('parses CLI arguments and rejects invalid envs/apps', () => {
		assert.deepEqual(parseDeployWriterArgs(['--env', 'qa', '--app', 'api-videos', '--', '--config', 'wrangler.qa.jsonc']), {
			env: 'qa',
			app: 'api-videos',
			deployArgs: ['--config', 'wrangler.qa.jsonc'],
		});
		assert.throws(() => parseDeployWriterArgs(['--env', 'dev', '--app', 'api-videos']), /--env/);
		assert.throws(() => parseDeployWriterArgs(['--env', 'production', '--app', 'web']), /--app/);
	});

	it('routes both production and QA discovery-writer deploys in deploy.yml through deploy-discovery-writer.ts', () => {
		const workflow = readFileSync(join(ROOT, '.github/workflows/deploy.yml'), 'utf8');
		for (const [env, app] of [
			['production', 'api-videos'],
			['production', 'admin-api'],
			['qa', 'api-videos'],
			['qa', 'admin-api'],
		] as const) {
			const needle = `deploy-discovery-writer.ts --env ${env} --app ${app}`;
			assert.ok(workflow.includes(needle), `deploy.yml missing: ${needle}`);
		}
		const prodJob = workflow.match(/\n  deploy-production:\n([\s\S]*)$/)?.[1] ?? '';
		assert.doesNotMatch(prodJob, /cd apps\/(?:api-videos|admin-api)\n[\s\S]{0,160}pnpm wrangler deploy\b/);
	});
});
