import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { currentVersion, isMissingWorker, parseVersionId, promote, releaseApps, ReleaseError, addressLine, selectDiscoveryWriter, UPLOAD_PAUSE_MS, UPLOAD_TRIES, type PromoteDeps, type ReleaseApp } from '../promote.ts';
import { migrationRollbackBlock, parseRollbackArgs, rollbackCommands, rollbackTarget } from '../rollback.ts';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { REQUEST_TIMEOUT_MS, runSmoke, VERSION_PAUSE_MS, VERSION_WAIT_MS, type CheckResult } from '../smoke.ts';
import { seoHostResponse } from './seo-host-fixture.ts';
import { attachWhenMissing, ensureCustomDomains, expectedDomains, type DomainRecord } from '../custom-domains.ts';
import { CfApiError } from '../cf-api.ts';
import { pendingMigrationTag, readAppliedMigrationTag, readVersionMigrationTag } from '../durable-object-migrations.ts';

const ROOT = resolve(import.meta.dirname, '../../..');
const V = (n: number) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
const status = (...versions: [string, number][]) => JSON.stringify({ versions: versions.map(([version_id, percentage]) => ({ version_id, percentage })) });

describe('releaseApps', () => {
	it('promotes consumers and APIs before the front ends', () => {
		assert.deepEqual(
			releaseApps(ROOT, 'production').map((a) => a.app),
			['processor', 'websocket-server', 'admin-api', 'api-videos', 'scheduler', 'web', 'admin-web']
		);
	});
	it('uses the production config at the top level and env.stage for stage', () => {
		const prod = Object.fromEntries(releaseApps(ROOT, 'production').map((a) => [a.app, a]));
		const stage = Object.fromEntries(releaseApps(ROOT, 'stage').map((a) => [a.app, a]));
		assert.deepEqual(prod.web.configArgs, ['-c', 'wrangler.production.jsonc']);
		assert.deepEqual(stage.web.configArgs, ['-c', 'wrangler.production.jsonc', '--env', 'stage']);
		assert.deepEqual(prod['api-videos'].configArgs, ['-c', 'wrangler.jsonc']);
		assert.deepEqual(stage['api-videos'].configArgs, ['-c', 'wrangler.jsonc', '--env', 'stage']);
		assert.equal(prod['api-videos'].worker, 'videos');
		assert.equal(stage['api-videos'].worker, 'videos-stage');
		assert.equal(stage['api-videos'].migrations.at(-1)?.tag, 'tus-upload-gate-v1');
		assert.equal(prod['api-videos'].migrations.at(-1)?.tag, 'tus-upload-gate-v1');
		assert.equal(stage['websocket-server'].migrations.at(-1)?.tag, 'v1');
		assert.deepEqual(stage.web.migrations, []);
	});
	it('uploads the one prebuilt bundle for plain workers, the OpenNext output for Next apps', () => {
		const apps = Object.fromEntries(releaseApps(ROOT, 'stage').map((a) => [a.app, a]));
		assert.equal(apps.processor.bundle, resolve(ROOT, 'dist/processor/index.js'));
		assert.equal(apps.web.bundle, null);
		assert.equal(apps['admin-web'].bundle, null);
	});
});

describe('wrangler output parsing', () => {
	it('reads the version id from versions upload and from deploy', () => {
		assert.equal(parseVersionId(`Uploaded videos\nWorker Version ID: ${V(1)}\n`), V(1));
		assert.equal(parseVersionId(`Deployed videos-stage triggers\nCurrent Version ID: ${V(2)}`), V(2));
		assert.throws(() => parseVersionId('nothing here'), /could not find the version id/);
	});
	it('refuses to release over a split deployment', () => {
		assert.equal(currentVersion(status([V(1), 100]), 'videos'), V(1));
		assert.throws(() => currentVersion(status([V(1), 90], [V(2), 10]), 'videos'), /split deployment/);
	});
	it('recognises a worker that was never deployed', () => {
		assert.ok(isMissingWorker('wrangler deployments status failed: This Worker does not exist on your account. [code: 10007]'));
		assert.ok(!isMissingWorker('Authentication error [code: 10000]'));
	});
});

/** A fake wrangler: records argv, answers status/upload/deploy. */
function fakeRun(serving: Record<string, string | null>) {
	const calls: { worker: string; args: string[]; input?: string }[] = [];
	let next = 10;
	const workerOf = (cwd: string) => cwd.split('/').at(-1)!;
	const run: PromoteDeps['run'] = (cwd, args, input) => {
		const app = workerOf(cwd);
		calls.push({ worker: app, args, input });
		if (args[0] === 'deployments') {
			if (serving[app] === null) throw new Error('This Worker does not exist on your account. [code: 10007]');
			return status([serving[app]!, 100]);
		}
		if (args[0] === 'versions' && args[1] === 'upload') return `Worker Version ID: ${V(next++)}`;
		if (args[0] === 'deploy') return `Current Version ID: ${V(next++)}`;
		return 'ok';
	};
	return { run, calls };
}

const twoApps = (env: 'stage' | 'production'): ReleaseApp[] => releaseApps(ROOT, env).filter((a) => a.app === 'api-videos' || a.app === 'web');
const pass: CheckResult[] = [{ name: 'x', ok: true, detail: '' }];
const deps = (run: PromoteDeps['run'], smoke: PromoteDeps['smoke'] = async () => pass): PromoteDeps => ({
	run,
	smoke,
	appliedMigrationTag: async (a) => a.migrations.at(-1)?.tag ?? null,
	waitForVersions: async () => {},
	waitForHosts: async () => {},
	ensureDomains: async () => {},
	log: () => {},
});

describe('Durable Object migrations', () => {
	const add = { tag: 'v2', new_sqlite_classes: ['Gate'] };
	const remove = { tag: 'v1', deleted_classes: ['OldGate'] };

	it('only checks the pending suffix of the migration history', () => {
		assert.equal(pendingMigrationTag('videos', [remove, add], 'v1'), 'v2');
		assert.equal(pendingMigrationTag('videos', [remove, add], 'v2'), null);
		assert.equal(pendingMigrationTag('videos', [add], null), 'v2');
		assert.throws(() => pendingMigrationTag('videos', [add], 'v3'), /v3.*not in/);
		assert.throws(() => pendingMigrationTag('videos', [remove, add], null), /v1.*expand-only/);
		assert.throws(() => pendingMigrationTag('videos', [add, add], null), /duplicate/);
	});

	it('blocks rollback across a migration, including the first one, but allows versions with the same tag', () => {
		assert.match(migrationRollbackBlock('v2', 'v1')!, /v2.*v1.*fix forward/);
		assert.match(migrationRollbackBlock('v1', null)!, /v1.*no tag.*fix forward/);
		assert.equal(migrationRollbackBlock('v2', 'v2'), null);
		assert.equal(migrationRollbackBlock(null, null), null);
	});

	it('reads the live tag for just the named Worker and the tag captured in a version', async () => {
		const calls: string[] = [];
		const cf = {
			accountId: 'test',
			async request<T>(method: string, path: string): Promise<T> {
				calls.push(`${method} ${path}`);
				const data = path.includes('/versions/')
					? { resources: { script_runtime: { migration_tag: 'v1' } } }
					: { default_environment: { script: { migration_tag: 'v2' } } };
				return data as T;
			},
		};
		assert.equal(await readAppliedMigrationTag(cf, 'videos-stage'), 'v2');
		assert.equal(await readVersionMigrationTag(cf, 'videos-stage', V(1)), 'v1');
		assert.deepEqual(calls, ['GET /workers/services/videos-stage', `GET /workers/scripts/videos-stage/versions/${V(1)}`]);
	});
});

describe('promote', () => {
	for (const env of ['stage', 'production'] as const) {
		it(`${env}: deploys a pending migration after 0% smoke, then skips the direct deploy on a later release`, async () => {
			const { run, calls } = fakeRun({ 'api-videos': V(1), web: V(2) });
			const smokeCalls: [boolean, string[]][] = [];
			const apps = twoApps(env);
			const api = apps[0];
			let applied: string | null = null;
			const taggedRun: PromoteDeps['run'] = (cwd, args) => {
				const output = run(cwd, args);
				if (cwd === api.cwd && args[0] === 'deploy') applied = 'tus-upload-gate-v1';
				return output;
			};
			const releaseDeps = {
				...deps(taggedRun, async (_env, overrides) => (smokeCalls.push([applied !== null, Object.keys(overrides ?? {})]), pass)),
				appliedMigrationTag: async () => applied,
			};
			const first = await promote(apps, env, 'r', releaseDeps);
			assert.equal(first[0].migrationTag, 'tus-upload-gate-v1');
			assert.deepEqual(smokeCalls, [[false, [apps[1].worker]], [true, [apps[1].worker]], [true, []]]);
			assert.deepEqual(calls.filter((c) => c.worker === api.app).map((c) => c.args.slice(0, 2)), [
				['deployments', 'status'], ['r2', 'object'], ['deploy', '-c'], ['r2', 'object'],
			]);
			assert.deepEqual(calls.find((c) => c.args[0] === 'deploy')!.args.slice(1, 1 + api.configArgs.length), api.configArgs);

			await promote(apps, env, 'r2', releaseDeps);
			assert.equal(calls.filter((c) => c.args[0] === 'deploy').length, 1);
			assert.ok(calls.some((c) => c.worker === api.app && c.args[0] === 'versions' && c.args[1] === 'upload'));
		});
	}

	it('selects a new writer generation before sending traffic to a candidate or rolling it back', async () => {
		const { run, calls } = fakeRun({ 'api-videos': V(1), web: V(2) });
		await assert.rejects(promote(twoApps('stage'), 'stage', 'r', deps(run, async (_env, overrides) =>
			overrides ? pass : [{ name: 'post', ok: false, detail: 'failed' }])), /post-promote smoke failed/);
		const api = calls.filter(call => call.worker === 'api-videos');
		const moves = api.filter(call => call.args[0] === 'rollback' || call.args[2] === V(10) + '@100%');
		assert.equal(moves.length, 2);
		const generations = moves.map(move => {
			const target = api[api.indexOf(move) - 1];
			assert.deepEqual(target.args, ['r2', 'object', 'put', 'global-settings-stage/discovery/visibility/v1/target/api-videos', '--pipe', '--remote']);
			return JSON.parse(target.input!);
		});
		assert.deepEqual(generations.map(g => g.version), [V(10), V(1)]);
		assert.notEqual(generations[0].rollout, generations[1].rollout);
	});

	it('halts before any upload when the live migration tag is absent from config history', async () => {
		const { run, calls } = fakeRun({ 'api-videos': V(1), web: V(2) });
		await assert.rejects(promote(twoApps('stage'), 'stage', 'r', { ...deps(run), appliedMigrationTag: async () => 'future' }), /future.*not in/);
		assert.ok(calls.every((call) => call.args[0] === 'deployments'));
	});

	it('leaves the migration pending if the gradual candidates fail 0% smoke', async () => {
		const { run, calls } = fakeRun({ 'api-videos': V(1), web: V(2) });
		await assert.rejects(promote(twoApps('production'), 'production', 'r', {
			...deps(run, async () => [{ name: 'x', ok: false, detail: 'down' }]),
			appliedMigrationTag: async () => null,
		}), /pre-traffic smoke failed/);
		assert.ok(!calls.some((c) => c.args[0] === 'deploy'));
	});

	it('rolls back gradual workers only when smoke fails after a migration deploy', async () => {
		const { run, calls } = fakeRun({ 'api-videos': V(1), web: V(2) });
		let smokes = 0;
		await assert.rejects(promote(twoApps('production'), 'production', 'r', {
			...deps(run, async () => smokes++ === 0 ? pass : [{ name: 'x', ok: false, detail: 'down' }]),
			appliedMigrationTag: async () => null,
		}), (error: unknown) => {
			assert.ok(error instanceof ReleaseError && !error.rolledBack);
			assert.match(error.message, /post-migration smoke failed.*fix forward/);
			assert.equal(error.released.find((r) => r.app === 'api-videos')?.migrationTag, 'tus-upload-gate-v1');
			return true;
		});
		assert.deepEqual(calls.filter((c) => c.args[0] === 'rollback').map((c) => c.worker), ['web']);
	});

	it('uploads, splits 0%, smokes with overrides, then moves 100% and deploys triggers', async () => {
		const { run, calls } = fakeRun({ 'api-videos': V(1), web: V(2) });
		const overridesSeen: (Record<string, string> | undefined)[] = [];
		const released = await promote(twoApps('production'), 'production', 'release abc', deps(run, async (_e, o) => (overridesSeen.push(o), pass)));
		assert.deepEqual(released, [
			{ app: 'api-videos', worker: 'videos', previous: V(1), candidate: V(10) },
			{ app: 'web', worker: 'al-ummah-now-production', previous: V(2), candidate: V(11) },
		]);
		const upload = calls.find((c) => c.args[1] === 'upload' && c.worker === 'api-videos')!.args;
		assert.deepEqual(upload.slice(-4), ['--no-bundle', resolve(ROOT, 'dist/api-videos/index.js'), '--message', 'release abc']);
		assert.ok(calls.some((c) => c.args.join(' ').startsWith(`versions deploy ${V(10)}@0% ${V(1)}@100%`)));
		assert.ok(calls.some((c) => c.args.join(' ').startsWith(`versions deploy ${V(10)}@100%`)));
		assert.equal(calls.filter((c) => c.args[0] === 'triggers').length, 2);
		assert.deepEqual(overridesSeen, [{ videos: V(10), 'al-ummah-now-production': V(11) }, undefined]);
	});

	describe('an upload that fails', () => {
		const usedToken = 'wrangler versions upload failed: A request to the Cloudflare API failed.\n  Completion token has already been consumed [code: 100312]';
		const failing = (times: number, message: string) => {
			const { run, calls } = fakeRun({ 'api-videos': V(1), web: V(2) });
			let uploads = 0;
			const pauses: number[] = [];
			const flaky: PromoteDeps['run'] = (cwd, args, input) => {
				const answer = run(cwd, args, input);
				if (args[1] === 'upload' && cwd.endsWith('web') && ++uploads <= times) throw new Error(message);
				return answer;
			};
			return { calls, pauses, uploads: () => uploads, deps: { ...deps(flaky), pause: async (ms: number) => void pauses.push(ms) } };
		};

		it('is sent again when Cloudflare failed it, and the release goes on', async () => {
			const f = failing(2, usedToken);
			const released = await promote(twoApps('production'), 'production', 'r', f.deps);
			assert.equal(released.length, 2);
			assert.equal(f.uploads(), UPLOAD_TRIES);
			assert.deepEqual(f.pauses, [UPLOAD_PAUSE_MS, UPLOAD_PAUSE_MS]);
		});

		it('stops the release with no traffic moved when Cloudflare keeps failing it', async () => {
			const f = failing(Infinity, usedToken);
			await assert.rejects(promote(twoApps('production'), 'production', 'r', f.deps), /100312/);
			assert.equal(f.uploads(), UPLOAD_TRIES);
			assert.ok(!f.calls.some((c) => c.args[0] === 'versions' && c.args[1] === 'deploy'));
		});

		it('fails at once when the fault is ours', async () => {
			const f = failing(Infinity, 'wrangler versions upload failed: Your Worker exceeded the size limit [code: 10027]');
			await assert.rejects(promote(twoApps('production'), 'production', 'r', f.deps), /10027/);
			assert.equal(f.uploads(), 1);
			assert.deepEqual(f.pauses, []);
		});
	});

	it('rolls every worker back (front ends first) when the pre-traffic smoke fails', async () => {
		const { run, calls } = fakeRun({ 'api-videos': V(1), web: V(2) });
		const fail = async () => [{ name: 'web: home page renders', ok: false, detail: 'HTTP 500' }];
		await assert.rejects(promote(twoApps('production'), 'production', 'r', deps(run, fail)), (e: unknown) => {
			assert.ok(e instanceof ReleaseError && e.rolledBack && /pre-traffic smoke failed/.test(e.message));
			return true;
		});
		const rollbacks = calls.filter((c) => c.args[0] === 'rollback');
		assert.deepEqual(rollbacks.map((c) => [c.worker, c.args[1], c.args[3]]), [
			['web', V(2), 'al-ummah-now-production'],
			['api-videos', V(1), 'videos'],
		]);
		// traffic never moved to a candidate
		assert.ok(!calls.some((c) => c.args[0] === 'versions' && c.args[1] === 'deploy' && c.args[2].endsWith('@100%')));
	});

	it('rolls back when the post-promote smoke fails', async () => {
		const { run, calls } = fakeRun({ 'api-videos': V(1), web: V(2) });
		let n = 0;
		const secondFails = async () => (n++ === 0 ? pass : [{ name: 'x', ok: false, detail: 'down' }]);
		await assert.rejects(promote(twoApps('production'), 'production', 'r', deps(run, secondFails)), /post-promote smoke failed/);
		assert.equal(calls.filter((c) => c.args[0] === 'rollback').length, 2);
	});

	it('reports a failed rollback instead of hiding it', async () => {
		const { run: base } = fakeRun({ 'api-videos': V(1), web: V(2) });
		const run = (cwd: string, args: string[]) => {
			if (args[0] === 'rollback' && cwd.endsWith('/web')) throw new Error('API down');
			return base(cwd, args);
		};
		await assert.rejects(promote(twoApps('production'), 'production', 'r', deps(run, async () => [{ name: 'x', ok: false, detail: '' }])), (e: unknown) => {
			assert.ok(e instanceof ReleaseError && !e.rolledBack && /ROLLBACK FAILED.*al-ummah-now-production/.test(e.message));
			return true;
		});
	});

	it('creates a missing stage worker with one deploy and leaves it out of the split and rollback', async () => {
		const { run, calls } = fakeRun({ 'api-videos': null, web: V(2) });
		const released = await promote(twoApps('stage'), 'stage', 'r', deps(run));
		assert.equal(released[0].previous, null);
		const api = calls.filter((c) => c.worker === 'api-videos').map((c) => c.args[0]);
		assert.deepEqual(api, ['deployments', 'r2', 'deploy', 'r2']);
		assert.deepEqual(calls.find((c) => c.worker === 'api-videos' && c.args[0] === 'deploy')!.args.slice(0, 7), [
			'deploy', '-c', 'wrangler.jsonc', '--env', 'stage', '--no-bundle', resolve(ROOT, 'dist/api-videos/index.js'),
		]);
	});

	it('waits for the custom domains before smoking only when a worker was bootstrapped', async () => {
		const waited: string[] = [];
		const withWait = (run: PromoteDeps['run']) => ({ ...deps(run), waitForHosts: async (e: string) => void waited.push(e) });
		await promote(twoApps('stage'), 'stage', 'r', withWait(fakeRun({ 'api-videos': V(1), web: V(2) }).run));
		assert.deepEqual(waited, []);
		await promote(twoApps('stage'), 'stage', 'r', withWait(fakeRun({ 'api-videos': null, web: V(2) }).run));
		assert.deepEqual(waited, ['stage']);
	});

	it('never bootstraps a production worker', async () => {
		const { run, calls } = fakeRun({ 'api-videos': null, web: V(2) });
		await assert.rejects(promote(twoApps('production'), 'production', 'r', deps(run)), /does not exist in production/);
		assert.ok(!calls.some((c) => c.args[0] === 'deploy'));
	});
});

describe('rollback', () => {
	const deployments = (...list: [string, [string, number][]][]) =>
		JSON.stringify(list.map(([created_on, versions]) => ({ created_on, versions: versions.map(([version_id, percentage]) => ({ version_id, percentage })) })));

	it('targets the version served before the latest deployment', () => {
		const json = deployments(['2026-11-01', [[V(1), 100]]], ['2026-11-02', [[V(2), 0], [V(1), 100]]], ['2026-11-03', [[V(2), 100]]]);
		assert.deepEqual(rollbackTarget(json, 'videos'), { current: V(2), target: V(1) });
	});
	it('refuses a mid-promote split without --to', () => {
		const json = deployments(['2026-11-01', [[V(1), 100]]], ['2026-11-02', [[V(2), 0], [V(1), 100]]]);
		assert.throws(() => rollbackTarget(json, 'videos'), /mid-promote/);
		assert.deepEqual(rollbackTarget(json, 'videos', V(1)), { current: V(1), target: V(1) });
	});
	it('accepts every app and needs a single app for --to', () => {
		assert.equal(parseRollbackArgs(['--env', 'production']).apps.length, 7);
		assert.deepEqual(parseRollbackArgs(['--env', 'stage', '--app', 'web,api-videos', '--dry-run']).apps, ['web', 'api-videos']);
		assert.throws(() => parseRollbackArgs(['--env', 'production', '--app', 'auth']), /unknown --app auth/);
		assert.throws(() => parseRollbackArgs(['--env', 'production', '--to', V(1)]), /single --app/);
		assert.throws(() => parseRollbackArgs(['--env', 'qa']), /--env stage\|production/);
	});
	it('addresses workers by name, front ends first', () => {
		const cmds = rollbackCommands(ROOT, parseRollbackArgs(['--env', 'production', '--reason', 'bad release']));
		assert.equal(cmds[0].worker, 'al-ummah-admin-web');
		assert.equal(cmds.at(-1)!.worker, 'al-ummah-now-processor');
		assert.deepEqual(cmds[0].listArgv, ['deployments', 'list', '--json', '--name', 'al-ummah-admin-web']);
		assert.deepEqual(cmds[0].argv(V(1)), ['rollback', V(1), '--name', 'al-ummah-admin-web', '-y', '--message', 'bad release']);
	});
});

describe('smoke', () => {
	/** A healthy env whose candidates answer every request that asks for them (X-Release-Check). */
	const fakeFetch = (overrides: { health?: string; callback?: string; live?: 'down' | 'html' } = {}) =>
		(async (input: string | URL | Request, init?: RequestInit) => {
			const response = await answer(overrides, input, init);
			if ((init?.headers as Record<string, string> | undefined)?.['X-Release-Check']) response.headers.set('X-Release-Check', 'ok');
			return response;
		}) as typeof fetch;
	const answer = async (overrides: { health?: string; callback?: string; live?: 'down' | 'html' }, input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const url = new URL(String(input));
			const headers = (init?.headers ?? {}) as Record<string, string>;
			const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
			if (url.pathname === '/health') {
				const m = headers['Cloudflare-Workers-Version-Overrides']?.match(new RegExp(`${url.hostname.startsWith('videos.api') ? 'videos-stage' : 'none'}="([^"]+)"`));
				return json({ status: 'healthy', deployment: overrides.health ?? m?.[1] ?? V(9) });
			}
			if (url.pathname === '/api/videos') return json({ videos: [] });
			if (url.hostname === 'live.stage.alummahnow.net') {
				if (overrides.live === 'down') throw new TypeError('fetch failed');
				if (overrides.live === 'html') return new Response('<html></html>', { status: 200 });
				return json({ now: 1 });
			}
			if (url.pathname === '/api/callback') return new Response(null, { status: 307, headers: { location: overrides.callback ?? '/auth/error?error=access_denied' } });
			if (url.hostname === 'videos.stage.alummahnow.net') {
				const seo = seoHostResponse(url.origin, false, url.pathname);
				if (seo) return seo;
			}
			return new Response('<html><body>ok</body></html>', { status: 200 });
	};

	/** A clock that moves only when somebody sleeps. */
	const clock = () => {
		let t = 0;
		return { now: () => t, sleep: async (ms: number) => void (t += ms) };
	};

	it('passes against a healthy env', async () => {
		const results = await runSmoke({ env: 'stage', fetchImpl: fakeFetch() });
		assert.deepEqual(results.filter((r) => !r.ok), []);
		assert.equal(results.length, 11);
	});
	it('fails when the live host answers but is not the live edge, notes a host not answering yet', async () => {
		const wrong = await runSmoke({ env: 'stage', fetchImpl: fakeFetch({ live: 'html' }) });
		assert.equal(wrong.find((r) => r.name.includes('live edge'))!.ok, false);
		const down = (await runSmoke({ env: 'stage', fetchImpl: fakeFetch({ live: 'down' }) })).find((r) => r.name.includes('live edge'))!;
		assert.equal(down.ok, true);
		assert.match(down.detail, /not answering yet/);
	});
	it('fails when the candidate did not answer through the override', async () => {
		const c = clock();
		const results = await runSmoke({ env: 'stage', overrides: { 'videos-stage': V(3) }, fetchImpl: fakeFetch({ health: V(1) }), ...c });
		const health = results.find((r) => r.name === 'api-videos: health')!;
		assert.equal(health.ok, false);
		assert.match(health.detail, new RegExp(`served by version ${V(1)}, expected candidate ${V(3)}`));
		// Waited for, as long as allowed and no longer
		assert.ok(c.now() > VERSION_WAIT_MS - VERSION_PAUSE_MS && c.now() <= VERSION_WAIT_MS, String(c.now()));
		assert.deepEqual(results.filter((r) => !r.ok).map((r) => r.name), ['api-videos: health']);
	});

	describe('the version that answers (v2026.11.25.5)', () => {
		const overrides = { 'al-ummah-admin-api-stage': V(6) };
		/** admin-api's /health answers with these in turn (the last one from then on); everything else is healthy. */
		const adminHealth = (...answers: (() => Response)[]) => {
			let n = 0;
			const base = fakeFetch();
			const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
				const url = new URL(String(input));
				if (url.hostname !== 'admin.api.stage.alummahnow.net' || url.pathname !== '/health') return base(input, init);
				return answers[Math.min(n++, answers.length - 1)]();
			}) as typeof fetch;
			return { fetchImpl, asked: () => n };
		};
		const says = (deployment: string, over: object = {}) => () => new Response(JSON.stringify({ status: 'healthy', deployment, ...over }), { status: 200 });
		const health = (results: CheckResult[]) => results.find((r) => r.name === 'admin-api: health')!;

		it('waits for the candidate when an edge location still answers with the version before', async () => {
			const c = clock();
			const h = adminHealth(says(V(1)), says(V(1)), says(V(6)));
			const results = await runSmoke({ env: 'stage', overrides, fetchImpl: h.fetchImpl, ...c });
			assert.deepEqual(results.filter((r) => !r.ok), []);
			assert.equal(health(results).detail, `version ${V(6)} (after ${(2 * VERSION_PAUSE_MS) / 1000} s)`);
			assert.equal(h.asked(), 3);
			assert.equal(c.now(), 2 * VERSION_PAUSE_MS);
		});

		it('does not wait for an error, a status or an unhealthy body, not even between tries', async () => {
			const bad: [string, () => Response, RegExp][] = [
				['status', () => new Response('no', { status: 500 }), /HTTP 500/],
				['unhealthy', says(V(6), { status: 'degraded' }), /status degraded/],
				['not JSON', () => new Response('<html>', { status: 200 }), /./],
				['network', () => { throw new TypeError('fetch failed'); }, /fetch failed/],
			];
			for (const [name, answer, detail] of bad) {
				const first = clock();
				const a = adminHealth(answer, says(V(6)));
				const atOnce = health(await runSmoke({ env: 'stage', overrides, fetchImpl: a.fetchImpl, ...first }));
				assert.deepEqual([atOnce.ok, a.asked(), first.now()], [false, 1, 0], name);
				assert.match(atOnce.detail, detail, name);
				const later = clock();
				const b = adminHealth(says(V(1)), answer, says(V(6)));
				const afterOne = health(await runSmoke({ env: 'stage', overrides, fetchImpl: b.fetchImpl, ...later }));
				assert.deepEqual([afterOne.ok, b.asked(), later.now()], [false, 2, VERSION_PAUSE_MS], name);
				assert.match(afterOne.detail, detail, name);
			}
		});

		it('asks once without overrides (after the promotion, waitForVersions reads the version)', async () => {
			const c = clock();
			const h = adminHealth(says(V(1)));
			const results = await runSmoke({ env: 'stage', fetchImpl: h.fetchImpl, ...c });
			assert.deepEqual([health(results).detail, h.asked(), c.now()], [`version ${V(1)}`, 1, 0]);
		});
	});
	describe('who answered the other checks (X-Release-Check)', () => {
		const WEB = 'al-ummah-now-stage';
		const overrides = { [WEB]: V(2), 'videos-stage': V(3), 'al-ummah-admin-web-stage': V(4), 'al-ummah-admin-api-stage': V(6), 'al-ummah-now-comms-stage': V(5) };
		const CHECKS = [
			'api-videos: public video list answers JSON', 'api-videos: live edge host answers', 'web: home page renders', 'web: sign-in callback error goes to the error page',
			'web: robots.txt', 'web: sitemap index lists this host', 'web: home page head (canonical, hreflang, og:image, robots)', 'admin-web: answers',
		];
		type Page = (url: URL, init: RequestInit, n: number) => Response | null | Promise<Response | null>;
		/** A healthy env, except what `page` answers; n counts the requests it was asked for. */
		const env = (page: Page = () => null) => {
			const base = fakeFetch();
			const seen: { url: URL; check: string | undefined }[] = [];
			let n = 0;
			const fetchImpl = (async (input: string | URL | Request, init: RequestInit) => {
				const url = new URL(String(input));
				const headers = init.headers as Record<string, string>;
				seen.push({ url, check: headers['X-Release-Check'] });
				if (url.pathname === '/health') {
					const worker = { 'videos.api.stage.alummahnow.net': 'videos-stage', 'realtime.stage.alummahnow.net': 'al-ummah-now-comms-stage', 'admin.api.stage.alummahnow.net': 'al-ummah-admin-api-stage' }[url.hostname]!;
					return new Response(JSON.stringify({ status: 'healthy', deployment: overrides[worker as keyof typeof overrides] }));
				}
				return (await page(url, init, n++)) ?? base(input, init);
			}) as typeof fetch;
			return { fetchImpl, seen };
		};
		const old = (response: Response) => response;
		const isWebHome = (url: URL) => url.hostname === 'videos.stage.alummahnow.net' && url.pathname === '/en';
		const result = (results: CheckResult[], name: string) => results.find((r) => r.name === name)!;

		it('asks each Worker for its own candidate, and passes at once when they answer', async () => {
			const c = clock();
			const e = env();
			const results = await runSmoke({ env: 'stage', overrides, fetchImpl: e.fetchImpl, ...c });
			assert.deepEqual(results.filter((r) => !r.ok), []);
			assert.equal(c.now(), 0);
			const by = new Map(e.seen.filter((s) => s.url.pathname !== '/health').map((s) => [s.url.hostname, s.check]));
			assert.deepEqual(Object.fromEntries(by), {
				'videos.api.stage.alummahnow.net': V(3), 'live.stage.alummahnow.net': V(3), 'videos.stage.alummahnow.net': V(2), 'admin.stage.alummahnow.net': V(4),
			});
		});

		it('sends nothing and asks once without overrides, or for a Worker that has no candidate', async () => {
			const c = clock();
			const plain = env(() => null);
			assert.deepEqual((await runSmoke({ env: 'stage', fetchImpl: plain.fetchImpl, ...c })).filter((r) => !r.ok), []);
			assert.ok(plain.seen.every((s) => s.check === undefined));
			const one = env();
			assert.deepEqual((await runSmoke({ env: 'stage', overrides: { [WEB]: V(2) }, fetchImpl: one.fetchImpl, ...c })).filter((r) => !r.ok), []);
			assert.ok(one.seen.every((s) => (s.check !== undefined) === (s.url.hostname === 'videos.stage.alummahnow.net')));
			assert.equal(c.now(), 0);
		});

		it('an old version that would pass every check passes none of them', async () => {
			const c = clock();
			const base = fakeFetch();
			const results = await runSmoke({ env: 'stage', overrides, fetchImpl: env(async (url, init) => old(await base(url, { ...init, headers: {} }))).fetchImpl, ...c });
			assert.deepEqual(results.filter((r) => !r.ok).map((r) => r.name), CHECKS);
			for (const r of results.filter((x) => !x.ok)) assert.match(r.detail, /^not answered by candidate [0-9a-f-]+ of \S+ \(after 90 s; last answer, of another version: /, r.name);
			// One deadline for all of them together
			assert.equal(c.now(), VERSION_WAIT_MS);
		});

		it('what an old version answers wrongly is not the candidate’s failure: asked again until it answers', async () => {
			const c = clock();
			const e = env((url, _init, n) => (isWebHome(url) && n < 4 ? old(new Response('gone', { status: 500 })) : null));
			const results = await runSmoke({ env: 'stage', overrides, fetchImpl: e.fetchImpl, ...c });
			assert.deepEqual(results.filter((r) => !r.ok), []);
			assert.equal(result(results, 'web: home page renders').detail, 'HTTP 200 HTML (after 10 s)');
			assert.equal(c.now(), 2 * VERSION_PAUSE_MS);
		});

		it('what the candidate answers wrongly fails at once, on the first try and after an old answer', async () => {
			for (const oldFirst of [false, true]) {
				const c = clock();
				let asked = 0;
				const e = env((url) => {
					if (!isWebHome(url)) return null;
					asked++;
					if (oldFirst && asked === 1) return old(new Response('<html></html>'));
					return new Response('broken', { status: 503, headers: { 'X-Release-Check': 'ok' } });
				});
				const home = result(await runSmoke({ env: 'stage', overrides, fetchImpl: e.fetchImpl, ...c }), 'web: home page renders');
				assert.deepEqual([home.ok, home.detail], [false, 'HTTP 503']);
				assert.equal(c.now(), oldFirst ? VERSION_PAUSE_MS : 0);
			}
		});

		it('a failed connection fails at once; the live edge host keeps its note for a new domain', async () => {
			const c = clock();
			const e = env((url) => {
				if (isWebHome(url) || url.hostname.startsWith('live.')) throw new TypeError('fetch failed');
				return null;
			});
			const results = await runSmoke({ env: 'stage', overrides, fetchImpl: e.fetchImpl, ...c });
			assert.deepEqual([result(results, 'web: home page renders').ok, result(results, 'web: home page renders').detail], [false, 'fetch failed']);
			assert.deepEqual([result(results, 'api-videos: live edge host answers').ok, c.now()], [true, 0]);
			assert.match(result(results, 'api-videos: live edge host answers').detail, /not answering yet/);
		});

		it('only an exact ok is proof', async () => {
			for (const value of ['OK', 'true', V(2), 'ok, ok']) {
				const c = clock();
				const base = fakeFetch();
				const e = env(async (url, init) => {
					if (!isWebHome(url)) return null;
					const res = await base(url, { ...init, headers: {} });
					res.headers.set('X-Release-Check', value);
					return res;
				});
				assert.match(result(await runSmoke({ env: 'stage', overrides, fetchImpl: e.fetchImpl, ...c }), 'web: home page renders').detail, /not answered by candidate/, value);
			}
		});

		it('robots.txt needs the proof in production as everywhere', async () => {
			for (const [smokeEnv, worker, host] of [['production', 'al-ummah-now-production', 'videos.alummahnow.net'], ['stage', WEB, 'videos.stage.alummahnow.net']] as const) {
				const run = async (headers: Record<string, string>) => {
					const body = smokeEnv === 'production' ? `User-agent: *\nAllow: /\nSitemap: https://${host}/sitemap.xml\n` : 'User-agent: *\nDisallow: /\n';
					const fetchImpl = (async (input: string | URL | Request) =>
						new URL(String(input)).pathname === '/robots.txt' ? new Response(body, { headers }) : new Response(JSON.stringify({ status: 'healthy', now: 1 }), { headers: { 'X-Release-Check': 'ok' } })) as typeof fetch;
					return result(await runSmoke({ env: smokeEnv, overrides: { [worker]: V(2) }, fetchImpl, ...clock() }), 'web: robots.txt');
				};
				assert.equal((await run({ 'X-Release-Check': 'ok' })).ok, true, smokeEnv);
				const lost = await run({});
				assert.equal(lost.ok, false, smokeEnv);
				assert.match(lost.detail, /not answered by candidate/, smokeEnv);
			}
		});

		it('promote moves no traffic when an old version answered a page check', async () => {
			const c = clock();
			const base = fakeFetch();
			const { run, calls } = fakeRun({ web: V(1) });
			const smoke: PromoteDeps['smoke'] = async (e, o) =>
				(await runSmoke({ env: e, overrides: o, fetchImpl: (async (url: string, init: RequestInit) => base(url, isWebHome(new URL(url)) ? { ...init, headers: {} } : init)) as typeof fetch, ...c })).filter((r) => r.name === 'web: home page renders');
			await assert.rejects(promote(releaseApps(ROOT, 'stage').filter((a) => a.app === 'web'), 'stage', 'm', deps(run, smoke)), /not answered by candidate/);
			assert.ok(!calls.some((x) => x.args[1] === 'deploy' && x.args[2].endsWith('@100%')));
			assert.ok(calls.some((x) => x.args[0] === 'rollback'));
		});
	});

	describe('a request that stalls', () => {
		const overrides = { 'al-ummah-admin-api-stage': V(6) };
		const isAdminHealth = (input: unknown) => {
			const url = new URL(String(input));
			return url.hostname === 'admin.api.stage.alummahnow.net' && url.pathname === '/health';
		};
		const health = (results: CheckResult[]) => results.find((r) => r.name === 'admin-api: health')!;

		/**
		 * A real server: no headers (/headers), or headers and half a body (/body), then nothing. Real sockets also keep
		 * the event loop alive: AbortSignal.timeout's timer does not, so a promise that only waits for it never settles.
		 */
		const stalling = async (run: (url: string) => Promise<void>) => {
			const server = createServer((req, res) => {
				if (req.url === '/body') res.writeHead(200, { 'Content-Type': 'application/json' }).write('{"status":');
			});
			await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
			try {
				await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
			} finally {
				server.closeAllConnections();
				await new Promise((r) => server.close(r));
			}
		};

		it('is a failure in any other check, and every request has a timeout', () =>
			stalling(async (url) => {
				const signals: unknown[] = [];
				const results = await runSmoke({
					env: 'stage',
					requestTimeoutMs: 50,
					fetchImpl: ((_input: unknown, init?: RequestInit) => {
						signals.push(init?.signal);
						return fetch(`${url}/headers`, init);
					}) as unknown as typeof fetch,
				});
				assert.ok(signals.length > 5);
				assert.ok(signals.every((s) => s instanceof AbortSignal));
				assert.ok(results.length > 5);
				// The live edge host included: it passes only when it refuses the connection
				for (const r of results) {
					assert.equal(r.ok, false, r.name);
					assert.match(r.detail, /timeout/i, r.name);
				}
			}));

		it('says so when the live edge host stalls in the middle of its body', () =>
			stalling(async (url) => {
				const base = fakeFetch();
				const results = await runSmoke({
					env: 'stage',
					requestTimeoutMs: 50,
					fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => (new URL(String(input)).pathname === '/time' ? fetch(`${url}/body`, init) : base(input, init))) as typeof fetch,
				});
				const failed = results.filter((r) => !r.ok);
				assert.deepEqual(failed.map((r) => r.name), ['api-videos: live edge host answers']);
				assert.match(failed[0].detail, /timeout/i);
			}));

		for (const path of ['/headers', '/body']) {
			it(`is not yet while the candidate is waited for, and a failure otherwise (${path})`, () =>
				stalling(async (url) => {
					const run = async (o?: Record<string, string>) => {
						let n = 0;
						const base = fakeFetch({ health: V(6) });
						const results = await runSmoke({
							env: 'stage',
							overrides: o,
							requestTimeoutMs: 50,
							sleep: async () => {},
							fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => (isAdminHealth(input) && n++ === 0 ? fetch(url + path, init) : base(input, init))) as typeof fetch,
						});
						return { health: health(results), asked: n };
					};
					const waited = await run(overrides);
					assert.deepEqual([waited.health.ok, waited.asked], [true, 2], waited.health.detail);
					const once = await run();
					assert.deepEqual([once.health.ok, once.asked], [false, 1]);
					assert.match(once.health.detail, /timeout/i);
				}));
		}

		it('never makes the wait longer than its deadline', async (t) => {
			const c = clock();
			let stalled = 0;
			const timeouts: number[] = [];
			t.mock.method(AbortSignal, 'timeout', (ms: number) => (timeouts.push(ms), new AbortController().signal));
			const base = fakeFetch();
			const results = await runSmoke({
				env: 'stage',
				overrides,
				now: () => c.now() + stalled,
				sleep: c.sleep,
				fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
					if (!isAdminHealth(input)) return base(input, init);
					stalled += timeouts.at(-1)!;
					throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
				}) as typeof fetch,
			});
			assert.equal(health(results).detail, `no answer in time, expected candidate ${V(6)} (after 90 s)`);
			assert.equal(c.now() + stalled, VERSION_WAIT_MS);
			assert.equal(Math.max(...timeouts), REQUEST_TIMEOUT_MS);
		});
	});
	it('fails when the callback error leaks off the error page (R4)', async () => {
		const results = await runSmoke({ env: 'stage', fetchImpl: fakeFetch({ callback: 'https://evil.example/' }) });
		assert.equal(results.find((r) => r.name.includes('callback'))!.ok, false);
	});
});

describe('d1-migrate', () => {
	it('migrates each database from the app that owns its migrations, -stage on stage', async () => {
		const { readFileSync } = await import('node:fs');
		const { parseJsonc } = await import('../jsonc.ts');
		const { migrateCommands } = await import('../d1-migrate.ts');
		for (const env of ['production', 'stage'] as const) {
			for (const { app, argv } of migrateCommands(env)) {
				const config = parseJsonc(readFileSync(resolve(ROOT, 'apps', app, 'wrangler.jsonc'), 'utf8')) as {
					d1_databases: { database_name: string; migrations_dir?: string }[];
					env: Record<string, { d1_databases: { database_name: string; migrations_dir?: string }[] }>;
				};
				const dbs = env === 'stage' ? config.env.stage.d1_databases : config.d1_databases;
				const db = dbs.find((d) => d.database_name === argv[3]);
				assert.ok(db?.migrations_dir, `${app} ${env} has no migrations_dir for ${argv[3]}`);
				assert.equal(argv.includes('--env'), env === 'stage');
			}
		}
	});
});

describe('where a database runs (d1-migrate)', () => {
	it('is read with the arguments of its migration, and is unknown for anything unexpected', async () => {
		const { databasePlace, migrateCommands, placeCommand } = await import('../d1-migrate.ts');
		assert.deepEqual(placeCommand(migrateCommands('stage')[0]!.argv), ['d1', 'execute', 'al-ummah-now-search-stage', '--remote', '-c', 'wrangler.jsonc', '--env', 'stage', '--json', '--command', 'SELECT 1']);
		assert.equal(databasePlace('note\n[{"results":[],"meta":{"served_by_region":"WNAM","served_by_colo":"DFW"}}]'), 'DFW (region WNAM)');
		assert.equal(databasePlace('[{"meta":{"served_by_region":"WNAM"}}]'), 'unknown (region WNAM)');
		for (const output of ['', 'not json', '[]x', '{"error":{}}']) assert.match(databasePlace(output), /^unknown/);
	});
});

describe('custom domains', () => {
	it('expects each public host on its env worker, only for the apps released', () => {
		assert.deepEqual(expectedDomains('production', ['admin-api', 'api-videos', 'processor']), {
			'videos.api.alummahnow.net': 'videos',
			'admin.api.alummahnow.net': 'al-ummah-admin-api',
			'live.alummahnow.net': 'videos',
		});
		assert.equal(expectedDomains('production', ['admin-api'])['live.alummahnow.net'], undefined);
		assert.equal(expectedDomains('stage', ['admin-api'])['admin.api.stage.alummahnow.net'], 'al-ummah-admin-api-stage');
	});

	const fakeCf = (records: DomainRecord[], opts: { refusePut?: boolean } = {}) => {
		const calls: string[] = [];
		const cf = {
			async request<T>(method: string, path: string, body?: { hostname: string; service: string; zone_id: string }): Promise<T> {
				calls.push(`${method} ${path}${body ? ` ${body.hostname}->${body.service}@${body.zone_id}` : ''}`);
				if (method === 'GET') return records.map((r) => ({ ...r })) as T;
				if (method === 'PUT') {
					const rec = records.find((r) => r.hostname === body!.hostname);
					if (!rec) {
						records.push({ id: `id-${body!.hostname}`, hostname: body!.hostname, service: body!.service, zone_id: body!.zone_id });
						return {} as T;
					}
					if (opts.refusePut && rec.service !== body!.service && records.includes(rec)) throw new CfApiError(409, 'hostname in use');
					rec.service = body!.service;
					return {} as T;
				}
				if (method === 'DELETE') {
					const rec = records.find((r) => path.endsWith(r.id))!;
					records.splice(records.indexOf(rec), 1, { ...rec, service: '' });
					opts.refusePut = false;
					return {} as T;
				}
				throw new Error(method);
			},
		};
		return { cf, calls };
	};
	const rec = (hostname: string, service: string): DomainRecord => ({ id: `id-${hostname}`, hostname, service, zone_id: 'zone1' });

	it('re-attaches a prod hostname a PR preview took, keeping the zone', async () => {
		const { cf, calls } = fakeCf([rec('admin.api.alummahnow.net', 'al-ummah-admin-api-pr-466'), rec('videos.api.alummahnow.net', 'videos')]);
		const moved = await ensureCustomDomains(cf, expectedDomains('production', ['admin-api', 'api-videos']), () => {});
		assert.deepEqual(moved, ['admin.api.alummahnow.net']);
		assert.deepEqual(calls.filter((c) => !c.startsWith('GET')), ['PUT /workers/domains admin.api.alummahnow.net->al-ummah-admin-api@zone1']);
	});

	it('changes nothing when every hostname is on its worker, and leaves unattached ones alone', async () => {
		const { cf, calls } = fakeCf([rec('videos.api.alummahnow.net', 'videos')]);
		const lines: string[] = [];
		assert.deepEqual(await ensureCustomDomains(cf, expectedDomains('production', ['admin-api', 'api-videos']), (l) => lines.push(l)), []);
		assert.deepEqual(calls, ['GET /workers/domains?per_page=500']);
		assert.match(lines.join('\n'), /admin\.api\.alummahnow\.net: not attached/);
	});

	it('attaches the prod live host when no worker has it, in its sibling zone', async () => {
		const { cf, calls } = fakeCf([rec('videos.api.alummahnow.net', 'videos')]);
		const moved = await ensureCustomDomains(cf, expectedDomains('production', ['api-videos']), () => {}, attachWhenMissing('production'));
		assert.deepEqual(moved, ['live.alummahnow.net']);
		assert.deepEqual(calls.filter((c) => !c.startsWith('GET')), ['PUT /workers/domains live.alummahnow.net->videos@zone1']);
	});

	it('never attaches a missing host that is not release-attached', async () => {
		const { cf, calls } = fakeCf([rec('videos.api.alummahnow.net', 'videos')]);
		await ensureCustomDomains(cf, expectedDomains('production', ['admin-api', 'api-videos']), () => {}, []);
		assert.deepEqual(calls.filter((c) => !c.startsWith('GET')), []);
	});

	it('detaches then attaches when the API refuses to move an attached hostname', async () => {
		const { cf, calls } = fakeCf([rec('admin.api.alummahnow.net', 'al-ummah-admin-api-pr-466')], { refusePut: true });
		await ensureCustomDomains(cf, expectedDomains('production', ['admin-api']), () => {});
		assert.deepEqual(calls.filter((c) => !c.startsWith('GET')), [
			'PUT /workers/domains admin.api.alummahnow.net->al-ummah-admin-api@zone1',
			'DELETE /workers/domains/id-admin.api.alummahnow.net',
			'PUT /workers/domains admin.api.alummahnow.net->al-ummah-admin-api@zone1',
		]);
	});

	it('promote fixes domains after uploading and before the 0% version check', async () => {
		const order: string[] = [];
		const run: PromoteDeps['run'] = (_cwd, args) => {
			order.push(args.slice(0, 2).join(' '));
			if (args[0] === 'deployments') return status([V(1), 100]);
			if (args[0] === 'versions' && args[1] === 'upload') return `Worker Version ID: ${V(9)}`;
			return '';
		};
		await promote(twoApps('production'), 'production', 'r', {
			...deps(run),
			ensureDomains: async (env, apps) => void order.push(`domains ${env} ${apps.join(',')}`),
			waitForVersions: async (_e, _w, override) => void order.push(`wait ${override}`),
		});
		const domains = order.indexOf('domains production api-videos,web');
		assert.ok(domains > order.lastIndexOf('versions upload'), order.join(' | '));
		assert.ok(domains < order.indexOf('versions deploy'), order.join(' | '));
		assert.ok(domains < order.indexOf('wait true'));
	});
});

describe('promote: skew protection', () => {
	it('passes each Next upload its deployment mapping, computed against the version serving now', async () => {
		const { run, calls } = fakeRun({ 'api-videos': V(1), web: V(2) });
		const asked: [string, string | null][] = [];
		const skewArgs: PromoteDeps['skewArgs'] = async (a, previous) => {
			asked.push([a.app, previous]);
			return a.app === 'web' ? ['--var', 'CF_DEPLOYMENT_MAPPING:{"b2":"current","b1":"v2"}'] : [];
		};
		await promote(twoApps('production'), 'production', 'release abc', { ...deps(run), skewArgs });
		assert.deepEqual(asked, [['api-videos', V(1)], ['web', V(2)]]);
		const webUpload = calls.find((c) => c.args[1] === 'upload' && c.worker === 'web')!.args;
		assert.ok(webUpload.includes('CF_DEPLOYMENT_MAPPING:{"b2":"current","b1":"v2"}'));
		const apiUpload = calls.find((c) => c.args[1] === 'upload' && c.worker === 'api-videos')!.args;
		assert.ok(!apiUpload.includes('--var'));
	});

	it('a bootstrap deploy carries the mapping too', async () => {
		const { run, calls } = fakeRun({ 'api-videos': V(1), web: null });
		await promote(twoApps('stage'), 'stage', 'release abc', { ...deps(run), skewArgs: async (a) => (a.app === 'web' ? ['--var', 'CF_DEPLOYMENT_MAPPING:{"b":"current"}'] : []) });
		const deploy = calls.find((c) => c.args[0] === 'deploy' && c.worker === 'web')!.args;
		assert.ok(deploy.includes('CF_DEPLOYMENT_MAPPING:{"b":"current"}'));
	});
});

describe('promote: skew protection check', () => {
	const snap = { app: 'web', url: 'https://videos.stage.alummahnow.net/en', deploymentId: 'b1', chunks: ['/_next/static/chunks/a.js'] };
	const result = (ok: boolean) => [{ name: 'skew protection (web)', ok, detail: ok ? 'ok' : '522' }];
	const fullDeploys = (calls: { args: string[] }[]) => calls.filter((c) => c.args[1] === 'deploy' && c.args.some((a) => a.endsWith('@100%')) && !c.args.some((a) => a.endsWith('@0%'))).length;

	for (const env of ['stage', 'production'] as const) {
		it(`${env}: the candidate at 0% must reach the serving build, or nothing moves (rollback)`, async () => {
			const { run, calls } = fakeRun({ 'api-videos': V(1), web: V(2) });
			const seen: (Record<string, string> | undefined)[] = [];
			const err = await promote(twoApps(env), env, 'r', {
				...deps(run),
				captureBuilds: async () => [snap],
				checkSkew: async (_e, _s, overrides) => (seen.push(overrides), result(false)),
			}).catch((e) => e);
			assert.ok(err instanceof ReleaseError && err.rolledBack, String(err));
			assert.match(err.message, /skew protection check failed before traffic moved/);
			assert.equal(fullDeploys(calls), 0, 'no candidate went to 100%');
			assert.equal(seen.length, 1);
			assert.equal(seen[0]?.[env === 'stage' ? 'al-ummah-now-stage' : 'al-ummah-now-production'], V(11));
		});
	}

	it('snapshots before 0%, checks at 0% (override) and again at 100%; a 100% failure on stage rolls back', async () => {
		const { run, calls } = fakeRun({ 'api-videos': V(1), web: V(2) });
		const order: string[] = [];
		const err = await promote(twoApps('stage'), 'stage', 'r', {
			...deps(run),
			captureBuilds: async (_e, apps) => (order.push(`capture ${apps.join(',')} at ${calls.filter((c) => c.args.some((a) => a.endsWith('@0%'))).length} splits`), [snap]),
			checkSkew: async (_e, s, overrides) => (order.push(`check ${s.length} ${overrides ? '0%' : '100%'}`), result(!!overrides)),
		}).catch((e) => e);
		assert.ok(err instanceof ReleaseError && err.rolledBack, String(err));
		assert.match(err.message, /skew protection check failed: /);
		assert.deepEqual(order, ['capture api-videos,web at 0 splits', 'check 1 0%', 'check 1 100%']);
	});

	it('in production a failure at 100% (after passing at 0%) is a warning, not a rollback', async () => {
		const { run } = fakeRun({ 'api-videos': V(1), web: V(2) });
		const lines: string[] = [];
		await promote(twoApps('production'), 'production', 'r', {
			...deps(run),
			log: (l) => lines.push(l),
			captureBuilds: async () => [snap],
			checkSkew: async (_e, _s, overrides) => result(!!overrides),
		});
		assert.ok(lines.some((l) => l.startsWith('::warning::skew protection check failed in production')));
		assert.ok(lines.some((l) => l.includes('PASS  skew protection (web) (candidate at 0%)')));
	});

	const timeoutAt100 = async (_e: unknown, _s: unknown, overrides?: Record<string, string>) => {
		if (overrides) return result(true);
		throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
	};

	it('in production a skew check that throws after the promote is a warning, not a rollback (v2026.12.15.9)', async () => {
		const { run, calls } = fakeRun({ 'api-videos': V(1), web: V(2) });
		const lines: string[] = [];
		const released = await promote(twoApps('production'), 'production', 'r', {
			...deps(run),
			log: (l) => lines.push(l),
			captureBuilds: async () => [snap],
			checkSkew: timeoutAt100,
		});
		assert.equal(released.length, 2);
		assert.ok(lines.some((l) => l === '::warning::skew protection check failed in production (no rollback): the check stopped: The operation was aborted due to timeout'), lines.join('\n'));
		assert.ok(!lines.some((l) => l.startsWith('Rolling back')));
		assert.equal(calls.filter((c) => c.args[0] === 'rollback').length, 0);
	});

	it('on stage a skew check that throws after the promote fails the release', async () => {
		const { run } = fakeRun({ 'api-videos': V(1), web: V(2) });
		const err = await promote(twoApps('stage'), 'stage', 'r', { ...deps(run), captureBuilds: async () => [snap], checkSkew: timeoutAt100 }).catch((e) => e);
		assert.ok(err instanceof ReleaseError && err.rolledBack, String(err));
		assert.match(err.message, /skew protection check failed: the check stopped: The operation was aborted due to timeout/);
	});

	it('prints every smoke result, passes included, at 0% and at 100%', async () => {
		const { run } = fakeRun({ 'api-videos': V(1), web: V(2) });
		const lines: string[] = [];
		const smoke: PromoteDeps['smoke'] = async () => [{ name: 'web: robots.txt', ok: true, detail: 'indexable, sitemap listed' }];
		await promote(twoApps('stage'), 'stage', 'r', { ...deps(run, smoke), log: (l) => lines.push(l) });
		assert.ok(lines.includes('PASS  web: robots.txt (candidate at 0%): indexable, sitemap listed'));
		assert.ok(lines.includes('PASS  web: robots.txt: indexable, sitemap listed'));
	});

	it('a snapshot failure does not block the release', async () => {
		const { run } = fakeRun({ 'api-videos': V(1), web: V(2) });
		const lines: string[] = [];
		await promote(twoApps('stage'), 'stage', 'r', { ...deps(run), log: (l) => lines.push(l), captureBuilds: async () => { throw new Error('timeout'); } });
		assert.ok(lines.some((l) => l.includes('could not snapshot')));
	});
});

it('wranglerFailureDetail keeps the [ERROR] block that warnings would push out of the tail', async () => {
	const { wranglerFailureDetail } = await import('../promote.ts');
	const out = `\x1b[31m✘ [ERROR]\x1b[0m Build failed with 1 error:\n  ✘ [ERROR] Could not resolve "@al-ummah/logger"\n${'▲ [WARNING] Duplicate key "options"\n'.repeat(200)}`;
	const detail = wranglerFailureDetail(out);
	assert.match(detail, /Could not resolve "@al-ummah\/logger"/);
	assert.match(detail, /Duplicate key/);
});

describe('the discovery writer marker', () => {
	const r2Fault = 'wrangler r2 object failed: ✘ [ERROR] Failed to fetch /accounts/***/r2/buckets/b/objects/k - 500: Internal Server Error;\n  {"success":false,"errors":[{"code":10001,"message":"We encountered an internal error. Please try again."}]}';
	const write = (failures: string[]) => {
		const sent: string[] = [];
		const pauses: number[] = [];
		const left = [...failures];
		const go = () => selectDiscoveryWriter((_cwd, _args, input) => {
			sent.push(input!);
			const fault = left.shift();
			if (fault) throw new Error(fault);
			return '';
		}, 'qa', 'api-videos', '/x', V(1), (ms) => pauses.push(ms));
		return { go, sent, pauses };
	};

	it('is sent again, unchanged, when Cloudflare failed it', () => {
		const w = write([r2Fault, 'fetch failed']);
		w.go();
		assert.equal(w.sent.length, 3);
		assert.equal(new Set(w.sent).size, 1);
		assert.deepEqual(w.pauses, [UPLOAD_PAUSE_MS, UPLOAD_PAUSE_MS]);
	});

	it('gives up after the last try, and at once on any other error', () => {
		const down = write(Array(UPLOAD_TRIES + 1).fill(r2Fault));
		assert.throws(down.go, /Internal Server Error/);
		assert.equal(down.sent.length, UPLOAD_TRIES);
		const refused = write(['wrangler r2 object failed: 403: Forbidden']);
		assert.throws(refused.go, /403/);
		assert.equal(refused.sent.length, 1);
	});
});

describe('where a Worker answers, in the release log', () => {
	it('is the setting, unknown when it could not be read', () => {
		assert.equal(addressLine('demo', { enabled: true, previews_enabled: false }), 'demo: triggers deployed; workers.dev ON, preview URLs off');
		assert.equal(addressLine('demo', { enabled: false, previews_enabled: true }), 'demo: triggers deployed; workers.dev off, preview URLs ON');
		for (const s of [null, {}, { enabled: 'x' }]) assert.equal(addressLine('demo', s), 'demo: triggers deployed; workers.dev unknown, preview URLs unknown');
	});

	it('is logged per Worker after its triggers, and a failed read does not fail the release', async () => {
		const { run } = fakeRun({ 'api-videos': V(1), web: V(2) });
		const lines: string[] = [];
		await promote(twoApps('production'), 'production', 'r', {
			...deps(run),
			log: (l) => lines.push(l),
			addressSetting: async (worker) => {
				if (worker === 'videos') throw new Error('403');
				return { enabled: false, previews_enabled: true };
			},
		});
		assert.ok(lines.includes('videos: triggers deployed; workers.dev unknown, preview URLs unknown'));
		assert.ok(lines.includes('al-ummah-now-production: triggers deployed; workers.dev off, preview URLs ON'));
	});
});
