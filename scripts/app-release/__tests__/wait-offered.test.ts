/** scripts/app-release/wait-offered.mjs: "offered" only once the update server's answer names the release. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
// @ts-expect-error plain JS module without types
import { waitOffered } from '../wait-offered.mjs';

function server(answers: (string | null | number)[]) {
	const urls: string[] = [];
	const logs: string[] = [];
	let sleeps = 0;
	const deps = {
		fetchImpl: async (url: string) => {
			urls.push(url);
			const a = answers[Math.min(urls.length, answers.length) - 1];
			return typeof a === 'number' ? new Response('{}', { status: a }) : Response.json({ update: { latestVersion: a } });
		},
		sleep: async () => void sleeps++,
		log: (line: string) => logs.push(line),
	};
	return { deps, urls, logs, sleeps: () => sleeps };
}
const RELEASE = { app: 'tools', platform: 'windows', tag: 'v2026.12.26', minutes: 5 };

test('waits through the old version, nothing and a 503, then reports the release as offered', async () => {
	const s = server(['2026.12.25.3', null, 503, '2026.12.26']);
	assert.equal(await waitOffered(RELEASE, s.deps), true);
	assert.equal(s.sleeps(), 3);
	assert.equal(new URL(s.urls[0]).search, '?app=tools&platform=windows&version=0.0.1&channel=stable&source=direct');
	assert.deepEqual(s.logs, ['v2026.12.26 is published, not offered yet (offers 2026.12.25.3); waiting', 'v2026.12.26 is offered to tools on windows']);
});

test('a newer release counts; an older one of the same day does not', async () => {
	assert.equal(await waitOffered({ ...RELEASE, minutes: 0 }, server(['2026.12.26.1']).deps), true);
	assert.equal(await waitOffered({ ...RELEASE, tag: 'v2026.12.26.2', minutes: 0 }, server(['2026.12.26.1']).deps), false);
	assert.equal(await waitOffered({ ...RELEASE, tag: 'v0.2.0', minutes: 0 }, server(['0.2.0-preview.1']).deps), false);
});

test('gives up after the time it was given and says the release is not offered', async () => {
	const s = server(['2026.12.25']);
	assert.equal(await waitOffered(RELEASE, s.deps), false);
	assert.equal(s.urls.length, 6);
	assert.match(s.logs.at(-1)!, /published, but not offered after 5 minutes \(offers 2026\.12\.25\)/);
});

test('bad usage exits 2 without asking anything', () => {
	const run = spawnSync(process.execPath, [fileURLToPath(new URL('../wait-offered.mjs', import.meta.url)), '--app', 'tools'], { encoding: 'utf8' });
	assert.equal(run.status, 2);
	assert.match(run.stderr, /--app, --platform and --tag are required/);
});

test('refuses a tag that is no release tag', async () => {
	const s = server(['2026.12.26']);
	await assert.rejects(waitOffered({ ...RELEASE, tag: 'latest' }, s.deps), /not a release tag/);
	assert.equal(s.urls.length, 0);
});
