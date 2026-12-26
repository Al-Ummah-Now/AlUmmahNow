/**
 * AUN-APP-UPDATES §3.2, §3.5, §3.6: the release index. Fixture feeds, manifests, key lists,
 * signatures, a private bucket and App Store answers; no network. Keys are generated per run.
 */
import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { appReleaseKeyId } from '@al-ummah/shared-types';
import { logger } from '../src/lib/logger';
import { compareAppVersions } from '@al-ummah/shared-types';
import {
	applyManifest,
	behindReason,
	emptyReleases,
	entryKey,
	indexReleases,
	indexStaleness,
	noKeyRepos,
	readReleases,
	readReleaseNotesForTag,
	ReleaseNotesUnavailableError,
	readReleasesHealth,
	releaseRepoFor,
	rootKeys,
	tagFromLatestRedirect,
	FEEDS_KEY,
	HEALTH_KEY,
	INDEX_REV,
	RELEASES_KEY,
	STALE_AFTER_MS,
	TAG_READS_PER_RUN,
	CRON_SLACK_MS,
} from '../src/lib/app-updates/releases';
import { runReleaseIndex, runReleaseIndexIfDue, STALE_ITEM_KEY } from '../src/lib/app-updates/run';

class MemoryKV {
	values = new Map<string, string>();
	/** Writes of the release index document */
	indexWrites = 0;
	async get(key: string, opts?: { type?: string }) {
		const v = this.values.get(key);
		if (v === undefined) return null;
		return opts?.type === 'json' ? JSON.parse(v) : v;
	}
	/** Every write and delete, in order (`put:<key>`, `delete:<key>`) */
	ops: string[] = [];
	/** The options of the last put, per key */
	putOptions = new Map<string, unknown>();
	async put(key: string, value: string, opts?: unknown) {
		if (key === RELEASES_KEY) this.indexWrites++;
		this.ops.push(`put:${key}`);
		this.putOptions.set(key, opts);
		this.values.set(key, value);
	}
	async delete(key: string) {
		this.ops.push(`delete:${key}`);
		this.values.delete(key);
	}
}

class MemoryBucket {
	/** Every key read, in order */
	gets: string[] = [];
	constructor(
		private files: Record<string, Uint8Array | string>,
		private fail?: (key: string) => boolean,
	) {}
	async get(key: string) {
		this.gets.push(key);
		if (this.fail?.(key)) throw new Error('R2 unavailable');
		const v = this.files[key];
		if (v === undefined) return null;
		const bytes = typeof v === 'string' ? new TextEncoder().encode(v) : v;
		return { size: bytes.byteLength, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
	}
}

const b64 = (bytes: ArrayBuffer) => Buffer.from(new Uint8Array(bytes)).toString('base64');
const enc = new TextEncoder();

async function keyPair() {
	const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
	const pub = b64(await crypto.subtle.exportKey('raw', pair.publicKey));
	return { pair, pub, keyId: await appReleaseKeyId(pub) };
}
type Key = Awaited<ReturnType<typeof keyPair>>;
async function signText(bytes: Uint8Array, ...ks: Key[]) {
	const signatures = [];
	for (const k of ks) signatures.push({ keyId: k.keyId, sig: b64(await crypto.subtle.sign({ name: 'Ed25519' }, k.pair.privateKey, bytes)) });
	return JSON.stringify({ signatures });
}

function atom(repo: string, tags: string[]) {
	return `<?xml version="1.0"?><feed>${tags.map((t) => `<entry><link rel="alternate" type="text/html" href="https://github.com/Al-Ummah-Now/${repo}/releases/tag/${t}"/></entry>`).join('')}</feed>`;
}

const TOOLS = 'AlUmmahNowTools';
function manifest(repo: string, tag: string, version: string, over: Record<string, unknown> = {}) {
	return {
		schema: 1,
		repo,
		tag,
		version,
		channel: 'stable',
		publishedAt: '2026-11-23T18:04:11Z',
		notes: { en: `Version ${version}.`, ar: `الإصدار ${version}.` },
		artifacts: [
			{ app: 'tools', platform: 'windows', arch: 'x64', kind: 'velopack-full', url: `https://github.com/Al-Ummah-Now/${repo}/releases/download/${tag}/full.nupkg`, sha256: 'a'.repeat(64), size: 10 },
			{ app: 'tools', platform: 'macos', arch: 'arm64', kind: 'velopack-full', url: `https://github.com/Al-Ummah-Now/${repo}/releases/download/${tag}/mac.nupkg`, sha256: 'b'.repeat(64), size: 10 },
		],
		stores: [],
		yanked: [],
		...over,
	};
}

type Routes = Record<string, { status: number; body?: string | Uint8Array; headers?: Record<string, string> }>;
function fakeFetch(routes: Routes, calls: string[] = []): typeof fetch {
	return (async (input: RequestInfo | URL) => {
		const url = String(input);
		calls.push(url);
		const r = routes[url];
		if (!r) return new Response('not found', { status: 404 });
		return new Response(r.body ?? '', { status: r.status, headers: r.headers });
	}) as typeof fetch;
}

const dl = (tag: string, file: string, repo = TOOLS) => `https://github.com/Al-Ummah-Now/${repo}/releases/download/${tag}/${file}`;
const atomFeed = (repo: string) => `https://github.com/Al-Ummah-Now/${repo}/releases.atom`;
const feed = (repo = TOOLS) => `https://api.github.com/repos/Al-Ummah-Now/${repo}/releases?per_page=30`;
const releaseList = (...releases: (string | { tag_name: string; draft: boolean; prerelease: boolean })[]) =>
	JSON.stringify(releases.map((r) => typeof r === 'string' ? { tag_name: r, draft: false, prerelease: false } : r));
const webReleases = (repo = TOOLS) => `https://github.com/Al-Ummah-Now/${repo}/releases`;
function releasePage(repo: string, tags: string[], incidentalTag?: string) {
	const toc = tags.map((tag, i) => ({ id: String(i + 1), anchorId: `release-${tag}`, label: tag }));
	const payload = { releasesIndexRoute: { repository: { name: repo, ownerLogin: 'Al-Ummah-Now' }, toc } };
	const link = incidentalTag ? `<a href="${webReleases(repo)}/tag/${incidentalTag}">tag</a>` : '';
	return `<script type="application/json" data-target="react-app.embeddedData">${JSON.stringify({ payload })}</script>${link}`;
}
const latest = (repo = TOOLS) => `https://github.com/Al-Ummah-Now/${repo}/releases/latest`;
const lookup = (bundle: string, mac = false) => `https://itunes.apple.com/lookup?bundleId=${bundle}${mac ? '&entity=macSoftware' : ''}`;

describe('release index', () => {
	let root: Key;
	let release: Key;
	let next: Key;
	before(async () => {
		[root, release, next] = await Promise.all([keyPair(), keyPair(), keyPair()]);
	});
	const env = (kv: MemoryKV, extra: Record<string, unknown> = {}) => ({ APP_CONFIG: kv as unknown as KVNamespace, UPDATE_ROOT_KEYS: JSON.stringify({ [TOOLS]: [root.pub] }), ...extra });
	/** No root key anywhere: the "no keys yet" state */
	const keyless = (kv: MemoryKV) => ({ APP_CONFIG: kv as unknown as KVNamespace });
	const keyList = (serial: number, keys: Key[], revoked: string[] = [], yanked: string[] = [], repo = TOOLS) =>
		enc.encode(JSON.stringify({ schema: 1, repo, serial, keys: keys.map((x) => ({ keyId: x.keyId, publicKey: x.pub })), revoked, yanked }));
	async function keyRoutes(serial: number, keys: Key[], revoked: string[] = [], yanked: string[] = []): Promise<Routes> {
		const list = keyList(serial, keys, revoked, yanked);
		return { [dl('update-keys', 'update-keys.json')]: { status: 200, body: list }, [dl('update-keys', 'update-keys.json.sig')]: { status: 200, body: await signText(list, root) } };
	}
	async function signedRoutes(tag: string, version: string, ...ks: Key[]): Promise<Routes> {
		return signedWith(tag, version, {}, ...ks);
	}
	/** A Tools release signed by `ks`, its manifest changed by `over` (`{ channel: 'beta' }`, `{ yanked: [...] }`) */
	async function signedWith(tag: string, version: string, over: Record<string, unknown>, ...ks: Key[]): Promise<Routes> {
		const bytes = enc.encode(JSON.stringify(manifest(TOOLS, tag, version, over)));
		return { [dl(tag, 'app-release.json')]: { status: 200, body: bytes }, [dl(tag, 'app-release.json.sig')]: { status: 200, body: await signText(bytes, ...ks) } };
	}

	it('indexes published Desktop releases and ignores bare tags and drafts', async () => {
		const kv = new MemoryKV();
		const repo = 'AlUmmahNowDesktop';
		const published = 'v2026.12.13';
		const draft = 'v2026.12.15';
		const bare = ['v2026.12.13.3', 'v2026.12.13.2'];
		const calls: string[] = [];
		const at = () => new Date('2026-12-14T08:50:00Z');
		const routes: Routes = {
			...others,
			[feed()]: { status: 200, body: releaseList() },
			[atomFeed(repo)]: { status: 200, body: atom(repo, [...bare, published]) },
			[feed(repo)]: { status: 200, body: releaseList(published, { tag_name: draft, draft: true, prerelease: false }) },
			[dl(published, 'app-release.json', repo)]: { status: 200, body: JSON.stringify(manifest(repo, published, published.slice(1))) },
			[dl(draft, 'app-release.json', repo)]: { status: 200, body: JSON.stringify(manifest(repo, draft, draft.slice(1))) },
		};

		const result = await indexReleases(keyless(kv), { fetchImpl: fakeFetch(routes, calls), now: at });
		assert.deepEqual(result.added.map((r) => r.tag), [published]);
		assert.deepEqual(result.health?.sources[repo], { okAt: at().toISOString(), via: 'feed' });
		assert.equal((await readReleases(kv as unknown as KVNamespace)).unpublished, undefined);
		assert.ok(!calls.some((url) => [...bare, draft].some((tag) => url.includes(`/download/${tag}/`))));
		assert.ok(!calls.includes(atomFeed(repo)));
	});

	it('clears an existing Desktop stale alert when the published list omits the mistag', async () => {
		const kv = new MemoryKV();
		const repo = 'AlUmmahNowDesktop';
		const source = `github:${repo}`;
		const previous = 'v2026.12.13';
		const mistag = 'v2026.12.13.3';
		const since = '2026-12-14T02:50:00.000Z';
		const at = () => new Date('2026-12-14T08:50:00Z');
		await kv.put(RELEASES_KEY, JSON.stringify({
			...emptyReleases(), rev: INDEX_REV, seen: { [source]: [previous] },
			unpublished: { [source]: { [mistag]: { since, next: '2026-12-14T09:45:00.000Z', checks: 6 } } },
		}));
		await kv.put(HEALTH_KEY, JSON.stringify({
			runAt: '2026-12-14T07:50:00.000Z', staleReportedAt: '2026-12-14T04:00:00.000Z',
			sources: { [repo]: { okAt: '2026-12-13T21:50:00.000Z', failedAt: since, reason: 'waiting' } },
		}));
		const routes: Routes = {
			...others,
			[feed()]: { status: 200, body: releaseList() },
			[atomFeed(repo)]: { status: 200, body: atom(repo, [mistag, previous]) },
			[feed(repo)]: { status: 200, body: releaseList(previous) },
		};

		const result = await indexReleases(keyless(kv), { fetchImpl: fakeFetch(routes), now: at });
		assert.equal(result.staleItem, 'resolved');
		assert.deepEqual(result.health?.sources[repo], { okAt: at().toISOString(), via: 'feed' });
		assert.equal((await readReleases(kv as unknown as KVNamespace)).unpublished, undefined);
	});

	it('a newer Desktop release supersedes an older published release still waiting for its files', async () => {
		const kv = new MemoryKV();
		const repo = 'AlUmmahNowDesktop';
		const older = 'v2026.12.13';
		const newest = 'v2026.12.14';
		const t0 = Date.parse('2026-12-14T06:50:00Z');
		const at = (h: number) => () => new Date(t0 + h * 3600_000);
		const routes: Routes = { ...others, [feed()]: { status: 200, body: releaseList() } };
		await indexReleases(keyless(kv), { fetchImpl: fakeFetch(routes), now: at(0) });
		routes[feed(repo)] = { status: 200, body: releaseList(older) };

		const waiting = await indexReleases(keyless(kv), { fetchImpl: fakeFetch(routes), now: at(6) });
		assert.equal(waiting.staleItem, 'stale');
		assert.equal(waiting.health?.sources[repo]?.reason, 'waiting');

		routes[feed(repo)] = { status: 200, body: releaseList(newest, older) };
		routes[dl(newest, 'app-release.json', repo)] = { status: 200, body: JSON.stringify(manifest(repo, newest, newest.slice(1))) };
		const recovered = await indexReleases(keyless(kv), { fetchImpl: fakeFetch(routes), now: at(7) });
		assert.deepEqual(recovered.added.map((r) => r.tag), [newest]);
		assert.equal(recovered.staleItem, 'resolved');
		assert.deepEqual(recovered.health?.sources[repo], { okAt: at(7)().toISOString(), via: 'feed' });
	});

	it('trusts only well-formed root keys of known repos', () => {
		assert.deepEqual(rootKeys(undefined), {});
		assert.deepEqual(rootKeys('nope'), {});
		const k = 'A'.repeat(43) + '=';
		assert.deepEqual(rootKeys(JSON.stringify({ AlUmmahNowTools: [k, 'short', 3], Other: [k] })), { AlUmmahNowTools: [k] });
	});

	it('keys set up: indexes a signed release per app and platform, and the App Store version', async () => {
		const kv = new MemoryKV();
		const calls: string[] = [];
		const routes: Routes = {
			[feed()]: { status: 200, body: releaseList('v2026.11.23', 'v2026.11.22') },
			...(await keyRoutes(1, [release])),
			...(await signedRoutes('v2026.11.23', '2026.11.23', release)),
			[dl('v2026.11.22', 'SHA256SUMS.txt')]: { status: 200, body: 'x' },
			[lookup('net.alummahnow.viewer')]: { status: 200, body: JSON.stringify({ resultCount: 1, results: [{ bundleId: 'net.alummahnow.viewer', version: '1.2.0', trackId: 42, trackViewUrl: 'https://apps.apple.com/app/id42' }] }) },
			[lookup('net.alummahnow.viewer.mac', true)]: { status: 200, body: JSON.stringify({ resultCount: 0, results: [] }) },
			[lookup('net.alummahnow.studio')]: { status: 200, body: JSON.stringify({ resultCount: 0, results: [] }) },
		};
		const r = await indexReleases(env(kv), { fetchImpl: fakeFetch(routes, calls), now: () => new Date('2026-11-23T19:00:00Z'), appStoreBundles: ['net.alummahnow.viewer', 'net.alummahnow.viewer.mac', 'net.alummahnow.studio'] });
		assert.deepEqual(r.keyLists, [{ repo: TOOLS, serial: 1 }]);
		assert.deepEqual(r.added, [{ source: `github:${TOOLS}`, repo: TOOLS, tag: 'v2026.11.23', signed: true }]);
		assert.deepEqual(r.problems, []);
		const doc = await readReleases(kv as unknown as KVNamespace);
		const win = doc.entries[entryKey('tools', 'windows', 'stable')];
		assert.equal(win.version, '2026.11.23');
		assert.equal(win.signed, true);
		assert.equal(win.private, false);
		assert.equal(win.artifacts.length, 1);
		assert.equal(win.url, `https://github.com/Al-Ummah-Now/${TOOLS}/releases/tag/v2026.11.23`);
		assert.equal(doc.keys[TOOLS]?.serial, 1);
		assert.equal(doc.appStore['net.alummahnow.viewer'].version, '1.2.0');
		assert.equal(doc.appStore['net.alummahnow.studio'], undefined);
		assert.deepEqual(doc.seen[`github:${TOOLS}`], ['v2026.11.23', 'v2026.11.22'], 'a published release without a manifest is seen too');
		assert.equal(win.history.length, 1, 'and never indexed: this repo has keys');
		assert.equal(kv.values.has('releases:running'), false, 'the run marker is cleared');

		calls.length = 0;
		const again = await indexReleases(env(kv), { fetchImpl: fakeFetch(routes, calls) });
		assert.deepEqual(again.added, []);
		assert.deepEqual(again.keyLists, [], 'the same key list again changes nothing');
		assert.ok(!calls.some((u) => u.includes('app-release.json')));
	});

	it('keys set up: a tampered or untrusted signature quarantines the release and reports it; a missing one waits (still uploading)', async () => {
		const kv = new MemoryKV();
		const stranger = await keyPair();
		const good = await signedRoutes('v2026.11.24', '2026.11.24', release);
		const tampered = (good[dl('v2026.11.24', 'app-release.json')].body as Uint8Array).slice();
		tampered[tampered.length - 3] ^= 1;
		const unsignedBytes = enc.encode(JSON.stringify(manifest(TOOLS, 'v2026.11.23', '2026.11.23')));
		const problems: { tag: string; reason: string }[] = [];
		const routes: Routes = {
			[feed()]: { status: 200, body: releaseList('v2026.11.25', 'v2026.11.24', 'v2026.11.23') },
			...(await keyRoutes(1, [release])),
			[dl('v2026.11.24', 'app-release.json')]: { status: 200, body: tampered },
			[dl('v2026.11.24', 'app-release.json.sig')]: good[dl('v2026.11.24', 'app-release.json.sig')],
			[dl('v2026.11.23', 'app-release.json')]: { status: 200, body: unsignedBytes },
			...(await signedRoutes('v2026.11.25', '2026.11.25', stranger)),
		};
		const r = await indexReleases(env(kv), { fetchImpl: fakeFetch(routes), onProblem: (p) => problems.push(p) });
		assert.deepEqual(r.added, []);
		assert.deepEqual(
			problems.map((p) => `${p.tag}:${p.reason}`),
			['v2026.11.25:unknown_key', 'v2026.11.24:bad_signature'],
		);
		const doc = await readReleases(kv as unknown as KVNamespace);
		assert.deepEqual(doc.entries, {}, 'nothing quarantined is indexed');
		assert.equal(doc.quarantined.length, 2);
		assert.equal(doc.unpublished?.[`github:${TOOLS}`]?.['v2026.11.23']?.missing, 'app-release.json.sig');
		assert.ok(!doc.seen[`github:${TOOLS}`]?.includes('v2026.11.23'));
	});

	it('no keys yet: an unsigned release is kept as unsigned and reported to nobody', async () => {
		const kv = new MemoryKV();
		const problems: unknown[] = [];
		const routes: Routes = {
			[feed()]: { status: 200, body: releaseList('v2026.11.23') },
			[dl('v2026.11.23', 'app-release.json')]: { status: 200, body: enc.encode(JSON.stringify(manifest(TOOLS, 'v2026.11.23', '2026.11.23'))) },
		};
		const r = await indexReleases(keyless(kv), { fetchImpl: fakeFetch(routes), onProblem: (p) => problems.push(p) });
		assert.deepEqual(r.added, [{ source: `github:${TOOLS}`, repo: TOOLS, tag: 'v2026.11.23', signed: false }]);
		assert.deepEqual(problems, []);
		assert.equal((await readReleases(kv as unknown as KVNamespace)).entries[entryKey('tools', 'windows', 'stable')].signed, false);
	});

	it('an old index re-reads a tag once GitHub publishes its draft', async () => {
		const kv = new MemoryKV();
		await kv.put(RELEASES_KEY, JSON.stringify({ entries: {}, seen: { [`github:${TOOLS}`]: ['v2026.11.24'] } }));
		const routes: Routes = { [feed()]: { status: 200, body: releaseList({ tag_name: 'v2026.11.24', draft: true, prerelease: false }) }, ...(await keyRoutes(1, [release])) };
		assert.deepEqual((await indexReleases(env(kv), { fetchImpl: fakeFetch(routes) })).added, []);
		assert.deepEqual((await readReleases(kv as unknown as KVNamespace)).seen[`github:${TOOLS}`], []);
		const published = { ...routes, [feed()]: { status: 200, body: releaseList('v2026.11.24') }, ...(await signedRoutes('v2026.11.24', '2026.11.24', release)) };
		const later = () => new Date(Date.now() + 2 * 3600_000);
		assert.equal((await indexReleases(env(kv), { fetchImpl: fakeFetch(published), now: later })).added.length, 1);
		assert.equal((await indexReleases(env(kv), { fetchImpl: fakeFetch(published), now: later })).added.length, 0);
		assert.equal((await readReleases(kv as unknown as KVNamespace)).unpublished, undefined);
	});

	it('a tag with no release files is looked at after 1 h, then less often (at most daily); Refresh now looks at once', async () => {
		const kv = new MemoryKV();
		const T0 = Date.parse('2026-12-08T21:00:00Z');
		const at = (h: number) => () => new Date(T0 + h * 3600_000);
		// An older published release still missing its files
		const routes: Routes = { [feed()]: { status: 200, body: releaseList('v2026.11.30.4', 'v2026.11.29') }, ...(await keyRoutes(1, [release])), ...(await signedRoutes('v2026.11.30.4', '2026.11.30.4', release)) };
		const asked = (calls: string[]) => calls.filter((u) => u.includes('/v2026.11.29/')).length;
		const run = async (h: number, extra: Record<string, unknown> = {}) => {
			const calls: string[] = [];
			await indexReleases(env(kv), { fetchImpl: fakeFetch(routes, calls), now: at(h), ...extra });
			return asked(calls);
		};
		assert.equal(await run(0), 2); // manifest + checksums, both 404
		assert.equal(await run(0.5), 0);
		assert.equal(await run(1), 2);
		assert.equal(await run(2), 0); // next after 2 h more
		assert.equal(await run(3), 2);
		assert.deepEqual((await readReleases(kv as unknown as KVNamespace)).unpublished?.[`github:${TOOLS}`]?.['v2026.11.29'], {
			since: new Date(T0).toISOString(), next: new Date(T0 + 7 * 3600_000 - 5 * 60_000).toISOString(), checks: 3,
		});
		// The wait never grows past a day
		await kv.put(RELEASES_KEY, JSON.stringify({ ...(await readReleases(kv as unknown as KVNamespace)), unpublished: { [`github:${TOOLS}`]: { 'v2026.11.29': { since: new Date(T0).toISOString(), next: new Date(T0 + 3 * 3600_000).toISOString(), checks: 9 } } } }));
		assert.equal(await run(3), 2);
		const scheduled = (await readReleases(kv as unknown as KVNamespace)).unpublished?.[`github:${TOOLS}`]?.['v2026.11.29'];
		assert.equal(scheduled?.next, new Date(T0 + 27 * 3600_000 - 5 * 60_000).toISOString());
		// The admin's Refresh now does not wait, and a tag still without files keeps its schedule (no write)
		const writes = kv.indexWrites;
		assert.equal(await run(4, { recheckUnpublished: true }), 2);
		assert.equal(await run(4.1, { recheckUnpublished: true }), 2);
		assert.deepEqual((await readReleases(kv as unknown as KVNamespace)).unpublished?.[`github:${TOOLS}`]?.['v2026.11.29'], scheduled);
		assert.equal(kv.indexWrites, writes);
		// The hourly cron firing a little early still counts as the next run
		const cronKv = new MemoryKV();
		const cronCalls: string[] = [];
		await indexReleases(env(cronKv), { fetchImpl: fakeFetch(routes, []), now: at(0) });
		await indexReleases(env(cronKv), { fetchImpl: fakeFetch(routes, cronCalls), now: () => new Date(T0 + 3600_000 - 60_000) });
		assert.equal(asked(cronCalls), 2);
		// Gone from the feed: forgotten
		routes[feed()] = { status: 200, body: releaseList() };
		await run(5);
		assert.equal((await readReleases(kv as unknown as KVNamespace)).unpublished, undefined);
	});

	it('a GitHub rate limit stops the run’s GitHub reads at once, logs one line, and the next run reads again', async () => {
		const kv = new MemoryKV();
		const T0 = Date.parse('2026-12-08T21:47:00Z');
		const at = (h: number) => () => new Date(T0 + h * 3600_000);
		const keys = await keyRoutes(1, [release]);
		const ok: Routes = { [feed()]: { status: 200, body: releaseList('v2026.11.30.7') }, ...keys, ...(await signedRoutes('v2026.11.30.7', '2026.11.30.7', release)) };
		const limitedRoutes: Routes = { ...ok, [dl('update-keys', 'update-keys.json')]: { status: 429 } };
		const calls: string[] = [];
		const logged: Array<[string, string]> = [];
		const original = { warn: logger.warn, info: logger.info };
		logger.warn = (message: string) => void logged.push(['warn', message]);
		logger.info = (message: string) => void logged.push(['info', message]);
		try {
			const first = await indexReleases(env(kv), { fetchImpl: fakeFetch(limitedRoutes, calls), now: at(0) });
			// Tools' key list hit the limit (Desktop, before it, has no root key and only a missing feed);
			// every later GitHub source waited, and nothing was reported to the admin
			assert.deepEqual(calls, [feed('AlUmmahNowDesktop'), latest('AlUmmahNowDesktop'), dl('update-keys', 'update-keys.json')]);
			assert.deepEqual(first.rateLimited, ['github:AlUmmahNowTools', 'github:AlUmmahNowApple', 'github:AlUmmahNowAndroid']);
			assert.deepEqual(first.problems, []);
			assert.equal((await readReleases(kv as unknown as KVNamespace)).githubLimitedSince, new Date(T0).toISOString());
			assert.equal(logged.filter(([, e]) => e.includes('AppUpdates')).length, 1);
			assert.equal(logged.filter(([level, e]) => level === 'warn' && e.includes('AppUpdates')).length, 0);

			// Still limited an hour on: nothing to write
			const writes = kv.indexWrites;
			await indexReleases(env(kv), { fetchImpl: fakeFetch(limitedRoutes), now: at(1) });
			assert.equal(kv.indexWrites, writes);

			// Still limited six hours on (the cron a minute early): now it is a warning
			logged.length = 0;
			await indexReleases(env(kv), { fetchImpl: fakeFetch(limitedRoutes), now: () => new Date(T0 + 6 * 3600_000 - 60_000) });
			assert.equal(logged.filter(([level, e]) => level === 'warn' && e.includes('GitHub keeps rate-limiting')).length, 1);

			// A manifest download limited mid-run: the tag is not marked seen, and is read next run
			const manifestLimited: Routes = { ...ok, [dl('v2026.11.30.7', 'app-release.json')]: { status: 429 } };
			const mid = await indexReleases(env(kv), { fetchImpl: fakeFetch(manifestLimited), now: at(7) });
			assert.ok(mid.rateLimited.includes(`github:${TOOLS}`));
			assert.equal((await readReleases(kv as unknown as KVNamespace)).seen[`github:${TOOLS}`]?.includes('v2026.11.30.7') ?? false, false);

			const next = await indexReleases(env(kv), { fetchImpl: fakeFetch(ok), now: at(8) });
			assert.deepEqual(next.rateLimited, []);
			assert.equal(next.added.length, 1);
			assert.equal((await readReleases(kv as unknown as KVNamespace)).githubLimitedSince, undefined);
		} finally {
			logger.warn = original.warn;
			logger.info = original.info;
		}
	});

	it('a feed or an App Store answer above its limit is refused; what was known stays', async () => {
		const kv = new MemoryKV();
		const doc = emptyReleases();
		doc.appStore['net.alummahnow.viewer'] = { version: '1.2.0', trackId: 1, url: 'https://apps.apple.com/app/id1', checkedAt: '' };
		await kv.put(RELEASES_KEY, JSON.stringify(doc));
		const r = await indexReleases(keyless(kv), {
			fetchImpl: fakeFetch({ [feed()]: { status: 200, body: 'x'.repeat(3 * 1024 * 1024) }, [lookup('net.alummahnow.viewer')]: { status: 200, body: ' '.repeat(300 * 1024) } }),
			appStoreBundles: ['net.alummahnow.viewer'],
		});
		assert.deepEqual(r.feedErrors.find((e) => e.source === `github:${TOOLS}`), { source: `github:${TOOLS}`, status: 'too_large' });
		assert.equal((await readReleases(kv as unknown as KVNamespace)).appStore['net.alummahnow.viewer'].version, '1.2.0');
	});

	it('asks the App Store at most daily, and only about the bundles that are set up', async () => {
		const kv = new MemoryKV();
		const asked: string[] = [];
		const run = (at: string, bundles?: string[]) => indexReleases(keyless(kv), { fetchImpl: fakeFetch({ [feed()]: { status: 200, body: releaseList() }, [lookup('net.alummahnow.viewer')]: { status: 403, body: '' } }, asked), now: () => new Date(at), ...(bundles ? { appStoreBundles: bundles } : {}) });
		const lookups = () => asked.filter((u) => new URL(u).hostname === 'itunes.apple.com');
		await run('2026-11-23T00:00:00Z');
		await run('2026-11-23T00:15:00Z', []);
		assert.deepEqual(lookups(), []);
		await run('2026-11-23T00:30:00Z', ['net.alummahnow.viewer']);
		await run('2026-11-23T00:45:00Z', ['net.alummahnow.viewer']);
		await run('2026-11-23T23:00:00Z', ['net.alummahnow.viewer']);
		assert.deepEqual(lookups(), [lookup('net.alummahnow.viewer')], 'a refusal counts as asked');
		await run('2026-11-24T00:30:00Z', ['net.alummahnow.viewer']);
		assert.equal(lookups().length, 2);
	});

	it('a file above its limit is refused without being read whole', async () => {
		const kv = new MemoryKV();
		const r = await indexReleases(keyless(kv), { fetchImpl: fakeFetch({ [feed()]: { status: 200, body: releaseList('v2026.11.24') }, [dl('v2026.11.24', 'app-release.json')]: { status: 200, body: ' '.repeat(300 * 1024) } }) });
		assert.deepEqual(r.problems.filter((p) => p.repo === TOOLS).map((p) => p.reason), ['too_large']);
	});

	it('a root key ends the unsigned notice for good, even if the variable is later removed or broken', async () => {
		const kv = new MemoryKV();
		const tag = 'v2026.11.24';
		const routes: Routes = { [feed()]: { status: 200, body: releaseList(tag) }, [dl(tag, 'app-release.json')]: { status: 200, body: JSON.stringify(manifest(TOOLS, tag, '2026.11.24')) } };
		const doc = async () => readReleases(kv as unknown as KVNamespace);
		await indexReleases(keyless(kv), { fetchImpl: fakeFetch(routes) });
		assert.ok(noKeyRepos(await doc(), undefined).has(TOOLS));
		assert.equal(noKeyRepos(await doc(), JSON.stringify({ [TOOLS]: [root.pub] })).has(TOOLS), false, 'at once, before any index run');
		await indexReleases(env(kv), { fetchImpl: fakeFetch(routes) });
		assert.deepEqual((await doc()).entries, {});
		assert.equal(noKeyRepos(await doc(), undefined).has(TOOLS), false);
		await indexReleases(keyless(kv), { fetchImpl: fakeFetch(routes) });
		assert.deepEqual((await doc()).entries, {}, 'never back to the unsigned path');
		const fresh = emptyReleases();
		for (const bad of ['nope', '[]', '"x"']) assert.equal(noKeyRepos(fresh, bad).size, 0, bad);
		assert.equal(noKeyRepos(fresh, JSON.stringify({ [TOOLS]: ['short'] })).has(TOOLS), false, 'a malformed key counts as configured');
		assert.equal(noKeyRepos(fresh, JSON.stringify({ [TOOLS]: [] })).has(TOOLS), true);
		assert.equal(noKeyRepos(fresh, JSON.stringify({ AlUmmahNowTool: [root.pub] })).size, 0, 'a mistyped repo name');
		fresh.keys[TOOLS] = { serial: 1, list: '{}', sig: '{}', revoked: [], yanked: [], acceptedAt: '' };
		assert.equal(noKeyRepos(fresh, undefined).has(TOOLS), false, 'a stored key list');
	});

	it('no keys yet: an unsigned manifest naming another tag is quarantined', async () => {
		const kv = new MemoryKV();
		const problems: { reason: string }[] = [];
		const routes: Routes = {
			[feed()]: { status: 200, body: releaseList('v2026.11.25') },
			[dl('v2026.11.25', 'app-release.json')]: { status: 200, body: enc.encode(JSON.stringify(manifest(TOOLS, 'v2026.11.20', '2026.11.20'))) },
		};
		await indexReleases(keyless(kv), { fetchImpl: fakeFetch(routes), onProblem: (p) => problems.push(p) });
		assert.deepEqual(problems.map((p) => p.reason), ['wrong_tag']);
		assert.equal(kv.values.has(RELEASES_KEY), true);
		assert.deepEqual((await readReleases(kv as unknown as KVNamespace)).entries, {});
	});

	it('a key list signed by anything but the root key is refused and reported; the repo stays without keys', async () => {
		const kv = new MemoryKV();
		const list = keyList(1, [release]);
		const problems: { tag: string; reason: string }[] = [];
		const routes: Routes = {
			[feed()]: { status: 200, body: releaseList() },
			[dl('update-keys', 'update-keys.json')]: { status: 200, body: list },
			[dl('update-keys', 'update-keys.json.sig')]: { status: 200, body: await signText(list, release) },
		};
		await indexReleases(env(kv), { fetchImpl: fakeFetch(routes), onProblem: (p) => problems.push(p) });
		// Refused: nothing of the repo is read until a list is accepted
		assert.deepEqual(problems.filter((p) => (p as { source: string }).source === `github:${TOOLS}`).map((p) => `${p.tag}:${p.reason}`), ['update-keys:key_list_unknown_key']);
		assert.equal((await readReleases(kv as unknown as KVNamespace)).keys[TOOLS], undefined);
	});

	it('fail closed: with a root key configured, a missing key list indexes nothing and marks no tag seen', async () => {
		const kv = new MemoryKV();
		const calls: string[] = [];
		const routes: Routes = {
			[feed()]: { status: 200, body: releaseList('v2026.11.23') },
			[dl('v2026.11.23', 'app-release.json')]: { status: 200, body: enc.encode(JSON.stringify(manifest(TOOLS, 'v2026.11.23', '2026.11.23'))) },
		};
		const r = await indexReleases(env(kv), { fetchImpl: fakeFetch(routes, calls) });
		assert.deepEqual(r.added, []);
		assert.ok(!calls.some((u) => u.includes('app-release.json')), 'no manifest is even fetched');
		const doc = await readReleases(kv as unknown as KVNamespace);
		assert.deepEqual(doc.entries, {});
		assert.equal(doc.seen[`github:${TOOLS}`], undefined, 'retried once the key list is there');
		assert.ok(r.problems.some((p) => p.repo === TOOLS && p.reason === 'key_list_not_accepted'));
	});

	it('rotation and revocation: a new list adds a key, revokes the old one and yanks a version', async () => {
		const kv = new MemoryKV();
		const run = async (routes: Routes) => indexReleases(env(kv), { fetchImpl: fakeFetch(routes) });
		await run({ [feed()]: { status: 200, body: releaseList('v2026.11.23') }, ...(await keyRoutes(1, [release])), ...(await signedRoutes('v2026.11.23', '2026.11.23', release)) });
		const problems: { tag: string; reason: string }[] = [];
		await indexReleases(env(kv), {
			fetchImpl: fakeFetch({
				[feed()]: { status: 200, body: releaseList('v2026.11.25', 'v2026.11.24', 'v2026.11.23') },
				...(await keyRoutes(2, [next], [release.keyId], ['2026.11.23'])),
				...(await signedRoutes('v2026.11.24', '2026.11.24', release)),
				...(await signedRoutes('v2026.11.25', '2026.11.25', next)),
			}),
			onProblem: (p) => problems.push(p),
		});
		assert.deepEqual(problems.map((p) => `${p.tag}:${p.reason}`), ['v2026.11.24:unknown_key'], 'the revoked key no longer signs');
		const doc = await readReleases(kv as unknown as KVNamespace);
		assert.equal(doc.keys[TOOLS]?.serial, 2);
		assert.deepEqual(doc.keys[TOOLS]?.revoked, [release.keyId]);
		assert.equal(doc.entries[entryKey('tools', 'windows', 'stable')].version, '2026.11.25');
	});

	it('a yanked latest version leaves the index', async () => {
		const kv = new MemoryKV();
		await indexReleases(env(kv), {
			fetchImpl: fakeFetch({ [feed()]: { status: 200, body: releaseList('v2026.11.23') }, ...(await keyRoutes(1, [release])), ...(await signedRoutes('v2026.11.23', '2026.11.23', release)) }),
		});
		await indexReleases(env(kv), { fetchImpl: fakeFetch({ [feed()]: { status: 200, body: releaseList('v2026.11.23') }, ...(await keyRoutes(2, [release], [], ['2026.11.23'])) }) });
		assert.equal((await readReleases(kv as unknown as KVNamespace)).entries[entryKey('tools', 'windows', 'stable')], undefined);
	});

	it('staff-only admin releases come from the private bucket, with no public links', async () => {
		const kv = new MemoryKV();
		const DESK = 'AlUmmahNowDesktop';
		const tag = 'admin-windows-v1.4.0';
		const m = manifest(DESK, tag, '1.4.0', {
			artifacts: [{ app: 'admin', platform: 'windows', arch: 'x64', kind: 'msix', url: `r2://app-releases/${DESK}/${tag}/AlUmmahNow-Admin.msix`, sha256: 'c'.repeat(64), size: 10 }],
		});
		const bytes = enc.encode(JSON.stringify(m));
		const list = keyList(1, [release], [], [], DESK);
		const bucket = new MemoryBucket({
			[`app-releases/${DESK}/index.json`]: JSON.stringify({ tags: [tag] }),
			[`app-releases/${DESK}/update-keys.json`]: list,
			[`app-releases/${DESK}/update-keys.json.sig`]: await signText(list, root),
			[`app-releases/${DESK}/${tag}/app-release.json`]: bytes,
			[`app-releases/${DESK}/${tag}/app-release.json.sig`]: await signText(bytes, release),
		});
		const r = await indexReleases(env(kv, { ADMIN_RELEASES: bucket, UPDATE_ROOT_KEYS: JSON.stringify({ AlUmmahNowDesktop: [root.pub] }) }), { fetchImpl: fakeFetch({}) });
		assert.deepEqual(r.added, [{ source: `admin:${DESK}`, repo: DESK, tag, signed: true }]);
		const e = (await readReleases(kv as unknown as KVNamespace)).entries[entryKey('admin', 'windows', 'stable')];
		assert.equal(e.private, true);
		assert.equal(e.url, null);
		assert.equal(e.manifestUrl, null);
	});

	it('only admin builds may point at the private bucket', async () => {
		const kv = new MemoryKV();
		const tag = 'v2026.11.23';
		const m = manifest(TOOLS, tag, '2026.11.23', { artifacts: [{ app: 'tools', platform: 'windows', kind: 'msi', url: `r2://app-releases/${TOOLS}/${tag}/x.msi`, sha256: 'a'.repeat(64), size: 1 }] });
		const problems: { reason: string }[] = [];
		await indexReleases(keyless(kv), {
			fetchImpl: fakeFetch({ [feed()]: { status: 200, body: releaseList(tag) }, [dl(tag, 'app-release.json')]: { status: 200, body: enc.encode(JSON.stringify(m)) } }),
			onProblem: (p) => problems.push(p),
		});
		assert.deepEqual(problems.map((p) => p.reason), ['bad_manifest']);
	});

	it('retries a manifest that could not be read, and survives a dead feed', async () => {
		const kv = new MemoryKV();
		const routes: Routes = {
			[feed()]: { status: 200, body: releaseList('v2026.11.26') },
			[dl('v2026.11.26', 'app-release.json')]: { status: 502 },
			[feed('AlUmmahNowDesktop')]: { status: 500 },
		};
		const r = await indexReleases(keyless(kv), { fetchImpl: fakeFetch(routes) });
		assert.deepEqual(r.feedErrors.find((e) => e.source === 'github:AlUmmahNowDesktop'), { source: 'github:AlUmmahNowDesktop', status: 500 });
		assert.equal((await readReleases(kv as unknown as KVNamespace)).seen[`github:${TOOLS}`]?.includes('v2026.11.26') ?? false, false);
	});

	it('a feed answered 429, or 403 with no requests left, is a rate limit; a plain 403 is a feed error', async () => {
		for (const [answer, limitedRun] of [
			[{ status: 429 }, true],
			[{ status: 403, headers: { 'x-ratelimit-remaining': '0' } }, true],
			[{ status: 403 }, false],
		] as const) {
			const kv = new MemoryKV();
			const r = await indexReleases(keyless(kv), { fetchImpl: fakeFetch({ [feed('AlUmmahNowDesktop')]: answer }) });
			if (limitedRun) {
				assert.deepEqual(r.rateLimited, ['github:AlUmmahNowDesktop', 'github:AlUmmahNowTools', 'github:AlUmmahNowApple', 'github:AlUmmahNowAndroid']);
				assert.deepEqual(r.feedErrors, []);
			} else {
				assert.deepEqual(r.rateLimited, []);
				assert.deepEqual(r.feedErrors.find((e) => e.source === 'github:AlUmmahNowDesktop'), { source: 'github:AlUmmahNowDesktop', status: 403 });
			}
		}
	});

	it('a GitHub rate limit keeps what was indexed and still reads the private admin bucket', async () => {
		const kv = new MemoryKV();
		const keys = await keyRoutes(1, [release]);
		const ok: Routes = { [feed()]: { status: 200, body: releaseList('v2026.11.30.7') }, ...keys, ...(await signedRoutes('v2026.11.30.7', '2026.11.30.7', release)) };
		await indexReleases(env(kv), { fetchImpl: fakeFetch(ok) });
		const before = await readReleases(kv as unknown as KVNamespace);
		assert.equal(Object.keys(before.entries).length > 0, true);
		assert.ok(before.keys[TOOLS]);

		const DESK = 'AlUmmahNowDesktop';
		const tag = 'admin-windows-v1.4.0';
		const bytes = enc.encode(JSON.stringify(manifest(DESK, tag, '1.4.0', {
			artifacts: [{ app: 'admin', platform: 'windows', arch: 'x64', kind: 'msix', url: `r2://app-releases/${DESK}/${tag}/AlUmmahNow-Admin.msix`, sha256: 'c'.repeat(64), size: 10 }],
		})));
		const list = keyList(1, [release], [], [], DESK);
		const bucket = new MemoryBucket({
			[`app-releases/${DESK}/index.json`]: JSON.stringify({ tags: [tag] }),
			[`app-releases/${DESK}/update-keys.json`]: list,
			[`app-releases/${DESK}/update-keys.json.sig`]: await signText(list, root),
			[`app-releases/${DESK}/${tag}/app-release.json`]: bytes,
			[`app-releases/${DESK}/${tag}/app-release.json.sig`]: await signText(bytes, release),
		});
		const r = await indexReleases(
			env(kv, { ADMIN_RELEASES: bucket, UPDATE_ROOT_KEYS: JSON.stringify({ [TOOLS]: [root.pub], [DESK]: [root.pub] }) }),
			{ fetchImpl: fakeFetch({ ...ok, [dl('update-keys', 'update-keys.json', DESK)]: { status: 429 } }) },
		);
		assert.ok(r.rateLimited.includes(`github:${DESK}`));
		assert.ok(r.rateLimited.includes(`github:${TOOLS}`));
		assert.deepEqual(r.added, [{ source: `admin:${DESK}`, repo: DESK, tag, signed: true }]);
		const after = await readReleases(kv as unknown as KVNamespace);
		for (const [key, entry] of Object.entries(before.entries)) assert.deepEqual(after.entries[key], entry);
		assert.deepEqual(after.keys[TOOLS], before.keys[TOOLS]);
		assert.deepEqual(after.seen[`github:${TOOLS}`], before.seen[`github:${TOOLS}`]);
	});

	it('reads a stored document defensively', async () => {
		const kv = new MemoryKV();
		await kv.put(RELEASES_KEY, JSON.stringify({ entries: {}, unpublished: ['x'], githubLimitedSince: 5 }));
		const doc = await readReleases(kv as unknown as KVNamespace);
		assert.equal(doc.unpublished, undefined);
		assert.equal(doc.githubLimitedSince, undefined);
	});

	it('skips while another run is going', async () => {
		const kv = new MemoryKV();
		await kv.put('releases:running', 'x');
		const r = await indexReleases(env(kv), { fetchImpl: fakeFetch({}) });
		assert.equal(r.skipped, 'running');
	});

	it('a pair keeps its newest version; older releases only join the history', () => {
		const doc = emptyReleases();
		applyManifest(doc, manifest(TOOLS, 'v2026.11.23', '2026.11.23') as never, true);
		applyManifest(doc, manifest(TOOLS, 'v2026.11.22.2', '2026.11.22.2') as never, true);
		applyManifest(doc, manifest(TOOLS, 'v2026.11.24', '2026.11.24') as never, true);
		const e = doc.entries[entryKey('tools', 'windows', 'stable')];
		assert.equal(e.version, '2026.11.24');
		assert.deepEqual(e.history.map((h) => h.version), ['2026.11.24', '2026.11.23', '2026.11.22.2']);
	});

	it('reads the prerelease flag from the GitHub release list when indexing', async () => {
		const kv = new MemoryKV();
		const tag = 'v2026.11.11';
		const m = manifest(TOOLS, tag, '2026.11.11');
		const routes: Routes = {
			[feed()]: { status: 200, body: releaseList({ tag_name: tag, draft: false, prerelease: true }) },
			[dl(tag, 'app-release.json')]: { status: 200, body: enc.encode(JSON.stringify(m)) },
		};
		await indexReleases(keyless(kv), { fetchImpl: fakeFetch(routes) });
		const doc = await readReleases(kv as unknown as KVNamespace);
		assert.equal(doc.entries[entryKey('tools', 'windows', 'stable')]?.prerelease, true);
	});
	// --- Production 2026-12-09: Tools 2026.12.09 published; a client on 2026.11.30.4 heard "up to date" ---

	/** The other repos answer with empty feeds, so only Tools has anything to read */
	const others: Routes = Object.fromEntries(['AlUmmahNowDesktop', 'AlUmmahNowApple', 'AlUmmahNowAndroid'].map((r) => [feed(r), { status: 200, body: releaseList() }]));

	/** GitHub as seen from Cloudflare's shared egress: api.github.com refuses every anonymous call. */
	function apiRefused(routes: Routes, calls: string[] = []): typeof fetch {
		const inner = fakeFetch(routes, calls);
		return (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.startsWith('https://api.github.com/')) {
				calls.push(url);
				return new Response('{"message":"API rate limit exceeded"}', { status: 403, headers: { 'x-ratelimit-remaining': '0' } });
			}
			return inner(input, init);
		}) as typeof fetch;
	}

	it('2026.12.09 is newer than 2026.11.30.4 (three parts against four, a leading zero)', () => {
		assert.equal(compareAppVersions('2026.12.09', '2026.11.30.4'), 1);
		assert.equal(compareAppVersions('2026.11.30.4', '2026.12.09'), -1);
		assert.equal(compareAppVersions('2026.12.09', '2026.12.9'), 0);
		const doc = emptyReleases();
		applyManifest(doc, manifest(TOOLS, 'v2026.11.30.4', '2026.11.30.4') as never, true);
		applyManifest(doc, manifest(TOOLS, 'v2026.12.09', '2026.12.09') as never, true);
		assert.equal(doc.entries[entryKey('tools', 'windows', 'stable')].version, '2026.12.09');
		assert.deepEqual(doc.entries[entryKey('tools', 'windows', 'stable')].history.map((h) => h.version), ['2026.12.09', '2026.11.30.4']);
	});

	it('uses the public Releases page for published releases and prereleases when the REST API hits its quota', async () => {
		const kv = new MemoryKV();
		const keys = await keyRoutes(1, [release]);
		const pages: Routes = Object.fromEntries(['AlUmmahNowDesktop', 'AlUmmahNowApple', 'AlUmmahNowAndroid'].map((repo) => [
			webReleases(repo), { status: 200, body: releasePage(repo, []) },
		]));
		const before: Routes = { ...pages, [webReleases()]: { status: 200, body: releasePage(TOOLS, ['v2026.11.30.4']) }, ...keys, ...(await signedRoutes('v2026.11.30.4', '2026.11.30.4', release)) };
		await indexReleases(env(kv), { fetchImpl: apiRefused(before), now: () => new Date('2026-11-30T16:47:00Z') });
		assert.equal((await readReleases(kv as unknown as KVNamespace)).entries[entryKey('tools', 'windows', 'stable')].version, '2026.11.30.4');

		const calls: string[] = [];
		const after: Routes = {
			...before,
			[webReleases()]: { status: 200, body: releasePage(TOOLS, ['v2026.12.09', 'v2026.11.30.7', 'v2026.11.30.4'], 'v2026.12.10') },
			...(await signedWith('v2026.11.30.7', '2026.11.30.7', { channel: 'beta', prerelease: true }, release)),
			...(await signedRoutes('v2026.12.09', '2026.12.09', release)),
		};
		const r = await indexReleases(env(kv), { fetchImpl: apiRefused(after, calls), now: () => new Date('2026-12-09T16:47:00Z') });
		assert.deepEqual(r.added.map((a) => a.tag), ['v2026.12.09', 'v2026.11.30.7']);
		assert.deepEqual(r.rateLimited, []);
		const entry = (await readReleases(kv as unknown as KVNamespace)).entries[entryKey('tools', 'windows', 'stable')];
		assert.equal(entry.version, '2026.12.09');
		assert.equal(entry.signed, true);
		assert.equal((await readReleases(kv as unknown as KVNamespace)).entries[entryKey('tools', 'windows', 'beta')].prerelease, true);
		assert.equal(calls.filter((u) => u === feed()).length, 1);
		assert.ok(!calls.includes(dl('v2026.12.10', 'app-release.json')), 'a mistag link in release notes is ignored');
		const health = await readReleasesHealth(kv as unknown as KVNamespace);
		assert.deepEqual(health?.sources[TOOLS], { okAt: '2026-12-09T16:47:00.000Z', via: 'feed' });
	});

	it('the feed rate-limited (429): the tokenless releases/latest redirect finds the new tag, still verified', async () => {
		const kv = new MemoryKV();
		const keys = await keyRoutes(1, [release]);
		await indexReleases(env(kv), { fetchImpl: fakeFetch({ [feed()]: { status: 200, body: releaseList('v2026.11.30.4') }, ...keys, ...(await signedRoutes('v2026.11.30.4', '2026.11.30.4', release)) }) });
		const redirect = { status: 302, headers: { location: 'https://github.com/Al-Ummah-Now/AlUmmahNowTools/releases/tag/v2026.12.09' } };
		const routes: Routes = { [feed()]: { status: 429 }, [latest()]: redirect, ...keys, ...(await signedRoutes('v2026.12.09', '2026.12.09', release)) };
		const calls: string[] = [];
		const r = await indexReleases(env(kv), { fetchImpl: fakeFetch(routes, calls), now: () => new Date('2026-12-09T16:47:00Z') });
		assert.deepEqual(r.added.map((a) => [a.tag, a.signed]), [['v2026.12.09', true]]);
		assert.deepEqual(r.rateLimited, []);
		assert.equal((await readReleases(kv as unknown as KVNamespace)).entries[entryKey('tools', 'windows', 'stable')].version, '2026.12.09');
		assert.equal((await readReleasesHealth(kv as unknown as KVNamespace))?.sources[TOOLS]?.via, 'latest');
		assert.ok(calls.includes(latest()));

		// Never unverified: a redirect to a tag whose manifest is signed by an unknown key is quarantined, not indexed
		const kv2 = new MemoryKV();
		await indexReleases(env(kv2), { fetchImpl: fakeFetch({ [feed()]: { status: 200, body: releaseList() }, ...keys }) });
		const rogue = await keyPair();
		const bad: Routes = { [feed()]: { status: 429 }, [latest()]: redirect, ...keys, ...(await signedRoutes('v2026.12.09', '2026.12.09', rogue)) };
		const r2 = await indexReleases(env(kv2), { fetchImpl: fakeFetch(bad) });
		assert.deepEqual(r2.added, []);
		assert.equal(r2.problems[0]?.reason, 'unknown_key');
		assert.equal((await readReleases(kv2 as unknown as KVNamespace)).entries[entryKey('tools', 'windows', 'stable')], undefined);
	});

	it('reads a releases/latest redirect strictly: only github.com, only this repo, only a tag of an app', () => {
		assert.equal(tagFromLatestRedirect('https://github.com/Al-Ummah-Now/AlUmmahNowTools/releases/tag/v2026.12.09', TOOLS), 'v2026.12.09');
		assert.equal(tagFromLatestRedirect('/Al-Ummah-Now/AlUmmahNowTools/releases/tag/v2026.12.09', TOOLS), 'v2026.12.09');
		for (const bad of [null, '', 'https://evil.example/Al-Ummah-Now/AlUmmahNowTools/releases/tag/v2026.12.09', 'https://github.com/Al-Ummah-Now/AlUmmahNowDesktop/releases/tag/v0.1.9', 'https://github.com/Al-Ummah-Now/AlUmmahNowTools/releases/tag/update-keys', 'https://github.com/Al-Ummah-Now/AlUmmahNowTools/releases', 'https://github.com/Al-Ummah-Now/AlUmmahNowTools/releases/tag/%E0%A4%A']) {
			assert.equal(tagFromLatestRedirect(bad, TOOLS), null, String(bad));
		}
	});

	it('health: a repo not read in full for 6 h makes the index stale, with the reason; one good read clears it', async () => {
		const kv = new MemoryKV();
		const T0 = Date.parse('2026-12-09T10:47:00Z');
		const at = (h: number) => () => new Date(T0 + h * 3600_000);
		const keys = await keyRoutes(1, [release]);
		const ok: Routes = { ...others, [feed()]: { status: 200, body: releaseList('v2026.11.30.4') }, ...keys, ...(await signedRoutes('v2026.11.30.4', '2026.11.30.4', release)) };
		await indexReleases(env(kv), { fetchImpl: fakeFetch(ok), now: at(0) });
		const limited: Routes = { ...ok, [feed()]: { status: 429 }, [latest()]: { status: 429 } };
		for (let h = 1; h <= 6; h++) await indexReleases(env(kv), { fetchImpl: fakeFetch(limited), now: at(h) });
		const health = await readReleasesHealth(kv as unknown as KVNamespace);
		assert.deepEqual(health?.sources[TOOLS], { okAt: new Date(T0).toISOString(), via: 'feed', failedAt: at(6)().toISOString(), reason: 'rate_limited', failingSince: at(1)().toISOString() });
		// 5 h 59 min after the last good read: not yet; 6 h: stale
		assert.equal(indexStaleness(health, new Date(T0 + STALE_AFTER_MS - 60_000)).stale, false);
		const s = indexStaleness(health, at(6)());
		assert.equal(s.stale, true);
		// Tools' limit also stopped the repos after it (Apple, Android): they are stale for the same reason
		assert.deepEqual(s.repos.find((r) => r.repo === TOOLS), { repo: TOOLS, channel: null, since: new Date(T0).toISOString(), reason: 'rate_limited', detail: null });
		assert.deepEqual(s.repos.map((r) => r.repo).sort(), ['AlUmmahNowAndroid', 'AlUmmahNowApple', TOOLS]);
		assert.deepEqual(indexStaleness(health, at(6)(), [TOOLS]).repos, [{ repo: TOOLS, channel: null, since: new Date(T0).toISOString(), reason: 'rate_limited', detail: null }]);
		assert.equal(indexStaleness(health, at(6)(), ['AlUmmahNowDesktop']).stale, false);
		// The index document itself was not rewritten by the limited runs
		await indexReleases(env(kv), { fetchImpl: fakeFetch(ok), now: at(7) });
		const fresh = await readReleasesHealth(kv as unknown as KVNamespace);
		assert.deepEqual(fresh?.sources[TOOLS], { okAt: at(7)().toISOString(), via: 'feed' });
		assert.equal(indexStaleness(fresh, at(7)()).stale, false);
	});

	it('health: no record yet is not stale; a repo never read in full is stale 6 h after its first failure; a cron that stops is stale', () => {
		const now = new Date('2026-12-09T17:00:00Z');
		const iso = (h: number) => new Date(now.getTime() - h * 3600_000).toISOString();
		assert.equal(indexStaleness(null, now).stale, false);
		assert.equal(indexStaleness({ runAt: iso(0), sources: { [TOOLS]: { failedAt: iso(0), reason: 'feed_http_503', failingSince: iso(5) } } }, now).stale, false);
		assert.deepEqual(indexStaleness({ runAt: iso(0), sources: { [TOOLS]: { failedAt: iso(0), reason: 'feed_http_503', failingSince: iso(6) } } }, now).repos, [{ repo: TOOLS, channel: null, since: null, reason: 'feed_http_503', detail: null }]);
		assert.deepEqual(indexStaleness({ runAt: iso(8), sources: { [TOOLS]: { okAt: iso(8), via: 'feed' } } }, now).repos, [{ repo: TOOLS, channel: null, since: iso(8), reason: 'not_run', detail: null }]);
		assert.equal(releaseRepoFor('tools', 'windows'), TOOLS);
		assert.equal(releaseRepoFor('viewer', 'windows'), 'AlUmmahNowDesktop');
		assert.equal(releaseRepoFor('studio', 'android'), 'AlUmmahNowAndroid');
		assert.equal(releaseRepoFor('viewer', 'macos'), 'AlUmmahNowApple');
		assert.equal(releaseRepoFor('viewer', 'web'), null);
	});

	it('stale: a key list not accepted for 6 h, with the reason (fresh repo, or a newer list refused)', async () => {
		const T0 = Date.parse('2026-12-09T10:47:00Z');
		const at = (h: number) => () => new Date(T0 + h * 3600_000);
		// A root key but no key list GitHub will give: nothing of the repo is read, run after run
		const kv = new MemoryKV();
		const none: Routes = { ...others, [feed()]: { status: 200, body: releaseList('v2026.12.09') }, ...(await signedRoutes('v2026.12.09', '2026.12.09', release)) };
		for (let h = 0; h <= 6; h++) await indexReleases(env(kv), { fetchImpl: fakeFetch(none), now: at(h) });
		let health = await readReleasesHealth(kv as unknown as KVNamespace);
		assert.equal(indexStaleness(health, at(5)(), [TOOLS]).stale, false);
		assert.deepEqual(indexStaleness(health, at(6)(), [TOOLS]).repos, [{ repo: TOOLS, channel: null, since: null, reason: 'key_list_not_accepted', detail: null }]);

		// Keys accepted (serial 1), then a serial 2 list that isn't signed by the root key: the repo's trust isn't current
		const kv2 = new MemoryKV();
		const ok: Routes = { ...others, [feed()]: { status: 200, body: releaseList('v2026.11.30.4') }, ...(await keyRoutes(1, [release])), ...(await signedRoutes('v2026.11.30.4', '2026.11.30.4', release)) };
		await indexReleases(env(kv2), { fetchImpl: fakeFetch(ok), now: at(0) });
		const list = keyList(2, [release, next]);
		const refused: Routes = { ...ok, [dl('update-keys', 'update-keys.json')]: { status: 200, body: list }, [dl('update-keys', 'update-keys.json.sig')]: { status: 200, body: await signText(list, release) } };
		for (let h = 1; h <= 6; h++) await indexReleases(env(kv2), { fetchImpl: fakeFetch(refused), now: at(h) });
		health = await readReleasesHealth(kv2 as unknown as KVNamespace);
		assert.deepEqual(indexStaleness(health, at(6)(), [TOOLS]).repos, [{ repo: TOOLS, channel: null, since: new Date(T0).toISOString(), reason: 'key_list_unknown_key', detail: null }]);
		// A key list that can't be downloaded (not a rate limit) is a passing failure, also stale after 6 h
		const kv3 = new MemoryKV();
		await indexReleases(env(kv3), { fetchImpl: fakeFetch(ok), now: at(0) });
		const down: Routes = { ...ok, [dl('update-keys', 'update-keys.json')]: { status: 502 } };
		for (let h = 1; h <= 6; h++) await indexReleases(env(kv3), { fetchImpl: fakeFetch(down), now: at(h) });
		assert.equal(indexStaleness(await readReleasesHealth(kv3 as unknown as KVNamespace), at(6)(), [TOOLS]).repos[0]?.reason, 'key_list_unreadable');
	});

	it('stale: a tag newer than the index that was quarantined, with the tag and reason; a newer good release clears it', async () => {
		const kv = new MemoryKV();
		const T0 = Date.parse('2026-12-09T10:47:00Z');
		const at = (h: number) => () => new Date(T0 + h * 3600_000);
		const keys = await keyRoutes(1, [release]);
		const rogue = await keyPair();
		const ok: Routes = { ...others, [feed()]: { status: 200, body: releaseList('v2026.11.30.4') }, ...keys, ...(await signedRoutes('v2026.11.30.4', '2026.11.30.4', release)) };
		await indexReleases(env(kv), { fetchImpl: fakeFetch(ok), now: at(0) });
		const bad: Routes = { ...ok, [feed()]: { status: 200, body: releaseList('v2026.12.09', 'v2026.11.30.4') }, ...(await signedRoutes('v2026.12.09', '2026.12.09', rogue)) };
		// Quarantined on its first run, then seen: every later run still knows the newest release is missing
		for (let h = 1; h <= 6; h++) await indexReleases(env(kv), { fetchImpl: fakeFetch(bad), now: at(h) });
		const health = await readReleasesHealth(kv as unknown as KVNamespace);
		assert.deepEqual(health?.sources[TOOLS], { okAt: new Date(T0).toISOString(), via: 'feed', failedAt: at(6)().toISOString(), reason: 'quarantined', detail: 'v2026.12.09: unknown_key', failingSince: at(1)().toISOString() });
		assert.equal(indexStaleness(health, at(5)(), [TOOLS]).stale, false);
		assert.deepEqual(indexStaleness(health, at(6)(), [TOOLS]).repos, [{ repo: TOOLS, channel: null, since: new Date(T0).toISOString(), reason: 'quarantined', detail: 'v2026.12.09: unknown_key' }]);
		assert.equal((await readReleases(kv as unknown as KVNamespace)).entries[entryKey('tools', 'windows', 'stable')].version, '2026.11.30.4', 'never indexed');
		// A newer, good release replaces it: nothing missing any more
		const fixed: Routes = { ...bad, [feed()]: { status: 200, body: releaseList('v2026.12.09.1', 'v2026.12.09', 'v2026.11.30.4') }, ...(await signedRoutes('v2026.12.09.1', '2026.12.09.1', release)) };
		await indexReleases(env(kv), { fetchImpl: fakeFetch(fixed), now: at(7) });
		const after = await readReleasesHealth(kv as unknown as KVNamespace);
		assert.deepEqual(after?.sources[TOOLS], { okAt: at(7)().toISOString(), via: 'feed' });
		assert.equal(indexStaleness(after, at(7)()).stale, false);
	});

	it('stale: a newer published release waiting for its files for 6 h; older incomplete releases keep their retry schedule', async () => {
		const kv = new MemoryKV();
		const T0 = Date.parse('2026-12-09T10:47:00Z');
		const at = (h: number) => () => new Date(T0 + h * 3600_000);
		const keys = await keyRoutes(1, [release]);
		// v2026.11.29 is an incomplete published release, older than everything read
		const ok: Routes = { ...others, [feed()]: { status: 200, body: releaseList('v2026.11.30.4', 'v2026.11.29') }, ...keys, ...(await signedRoutes('v2026.11.30.4', '2026.11.30.4', release)) };
		for (let h = 0; h <= 8; h++) await indexReleases(env(kv), { fetchImpl: fakeFetch(ok), now: at(h) });
		let health = await readReleasesHealth(kv as unknown as KVNamespace);
		assert.deepEqual(health?.sources[TOOLS], { okAt: at(8)().toISOString(), via: 'feed' });
		assert.ok((await readReleases(kv as unknown as KVNamespace)).unpublished?.[`github:${TOOLS}`]?.['v2026.11.29'], 'still waited for');
		// A newer published release with no release files is missing from its first sighting
		const incomplete: Routes = { ...ok, [feed()]: { status: 200, body: releaseList('v2026.12.09', 'v2026.11.30.4', 'v2026.11.29') } };
		for (let h = 9; h <= 14; h++) await indexReleases(env(kv), { fetchImpl: fakeFetch(incomplete), now: at(h) });
		health = await readReleasesHealth(kv as unknown as KVNamespace);
		assert.equal(health?.sources[TOOLS]?.reason, 'waiting');
		assert.equal(health?.sources[TOOLS]?.detail, `v2026.12.09 since ${at(9)().toISOString()}`);
		assert.equal(indexStaleness(health, at(13)(), [TOOLS]).stale, false);
		assert.deepEqual(indexStaleness(health, at(14)(), [TOOLS]).repos.map((r) => [r.reason, r.since]), [['waiting', at(8)().toISOString()]]);
		// The files arrive and the release can be indexed
		await indexReleases(env(kv), { fetchImpl: fakeFetch({ ...incomplete, ...(await signedRoutes('v2026.12.09', '2026.12.09', release)) }), now: at(15), recheckUnpublished: true });
		health = await readReleasesHealth(kv as unknown as KVNamespace);
		assert.deepEqual(health?.sources[TOOLS], { okAt: at(15)().toISOString(), via: 'feed' });
		assert.equal((await readReleases(kv as unknown as KVNamespace)).entries[entryKey('tools', 'windows', 'stable')].version, '2026.12.09');
	});

	describe('Apple releases carry no files (every Apple app ships through the App Store)', () => {
		const APPLE = 'AlUmmahNowApple';
		const id = `github:${APPLE}`;
		const T0 = Date.parse('2026-12-24T12:47:00Z');
		const at = (h: number) => () => new Date(T0 + h * 3600_000);
		const bare = ['v0.1.28', 'v0.1.27', 'v0.1.26', 'v0.1.25'];
		const withSums = 'v0.1.8';
		const kvOf = (kv: MemoryKV) => kv as unknown as KVNamespace;
		/** No manifest and no SHA256SUMS.txt for the newest four; the last one before the change has its sums */
		const appleRoutes = (...tags: string[]): Routes => ({
			...others,
			[feed()]: { status: 200, body: releaseList() },
			[feed(APPLE)]: { status: 200, body: releaseList(...tags) },
			[dl(withSums, 'SHA256SUMS.txt', APPLE)]: { status: 200, body: `${'a'.repeat(64)}  x.dmg\n` },
		});

		it('are read in full on their first sighting, and each only once', async () => {
			const kv = new MemoryKV();
			const calls: string[] = [];
			const routes = appleRoutes(...bare, withSums);
			const r = await indexReleases(keyless(kv), { fetchImpl: fakeFetch(routes, calls), now: at(0) });
			assert.deepEqual([r.problems, r.staleItem], [[], null]);
			assert.deepEqual(r.health?.sources[APPLE], { okAt: at(0)().toISOString(), via: 'feed' });
			const doc = await readReleases(kvOf(kv));
			assert.equal(doc.unpublished, undefined);
			assert.deepEqual(doc.seen[id], [...bare, withSums]);
			calls.length = 0;
			const later = await indexReleases(keyless(kv), { fetchImpl: fakeFetch(routes, calls), now: at(8) });
			assert.equal(indexStaleness(later.health ?? null, at(8)()).stale, false);
			assert.deepEqual(calls.filter((u) => u.includes(`${APPLE}/releases/download/`)), []);
		});

		it('tags an earlier build left waiting clear on the next run, before their own time, and the open item resolves', async () => {
			const kv = new MemoryKV();
			const since = at(-18)().toISOString();
			// Not due for most of a day: the schedule of files that never come holds nothing up
			const wait = { since, next: at(20)().toISOString(), checks: 18 };
			await kv.put(RELEASES_KEY, JSON.stringify({ ...emptyReleases(), rev: INDEX_REV, seen: { [id]: [withSums] }, unpublished: { [id]: Object.fromEntries(bare.map((t) => [t, wait])) } }));
			await kv.put(HEALTH_KEY, JSON.stringify({
				runAt: at(-1)().toISOString(), staleReportedAt: at(-12)().toISOString(),
				sources: { [APPLE]: { okAt: at(-19)().toISOString(), failedAt: at(-1)().toISOString(), reason: 'waiting', detail: `${bare[0]} since ${since}`, failingSince: since } },
			}));
			const r = await indexReleases(keyless(kv), { fetchImpl: fakeFetch(appleRoutes(...bare, withSums)), now: at(0) });
			assert.equal(r.staleItem, 'resolved');
			// What the admin Releases tab shows: this record and the staleness made from it
			const health = await readReleasesHealth(kvOf(kv));
			assert.deepEqual(health, { runAt: at(0)().toISOString(), sources: health?.sources });
			assert.deepEqual(health?.sources[APPLE], { okAt: at(0)().toISOString(), via: 'feed' });
			assert.deepEqual(indexStaleness(health, at(0)()), { stale: false, repos: [], lastOkAt: null });
			assert.equal((await readReleases(kvOf(kv))).unpublished, undefined);
		});

		it('one that does carry a manifest is indexed; one whose signature is still missing waits as before', async () => {
			const kv = new MemoryKV();
			const list = keyList(1, [release], [], [], APPLE);
			const bytes = enc.encode(JSON.stringify(manifest(APPLE, 'v0.1.28', '0.1.28', { artifacts: [], stores: [{ app: 'studio', platform: 'macos', source: 'testflight' }] })));
			const sig = { status: 200, body: await signText(bytes, release) };
			const routes: Routes = {
				...appleRoutes(...bare),
				[dl('update-keys', 'update-keys.json', APPLE)]: { status: 200, body: list },
				[dl('update-keys', 'update-keys.json.sig', APPLE)]: { status: 200, body: await signText(list, root) },
				[dl('v0.1.28', 'app-release.json', APPLE)]: { status: 200, body: bytes },
			};
			const appleEnv = { APP_CONFIG: kvOf(kv), UPDATE_ROOT_KEYS: JSON.stringify({ [APPLE]: [root.pub] }) };
			const half = await indexReleases(appleEnv, { fetchImpl: fakeFetch(routes), now: at(0) });
			assert.equal(half.health?.sources[APPLE]?.reason, 'waiting');
			assert.deepEqual(Object.keys((await readReleases(kvOf(kv))).unpublished?.[id] ?? {}), ['v0.1.28']);
			// Its schedule still holds: a signature on its way is not looked at every run
			const calls: string[] = [];
			await indexReleases(appleEnv, { fetchImpl: fakeFetch(routes, calls), now: at(0.2) });
			assert.ok(!calls.includes(dl('v0.1.28', 'app-release.json', APPLE)));
			const r = await indexReleases(appleEnv, { fetchImpl: fakeFetch({ ...routes, [dl('v0.1.28', 'app-release.json.sig', APPLE)]: sig }), now: at(1) });
			assert.deepEqual(r.added.map((a) => [a.tag, a.signed]), [['v0.1.28', true]]);
			assert.equal((await readReleases(kvOf(kv))).entries[entryKey('studio', 'macos', 'stable')].version, '0.1.28');
			assert.deepEqual(r.health?.sources[APPLE], { okAt: at(1)().toISOString(), via: 'feed' });
		});

		it('a failed or rate-limited manifest read is not "no files": the tag stays unread', async () => {
			for (const [status, reason] of [[503, 'manifest_unreadable'], [429, 'rate_limited']] as const) {
				const kv = new MemoryKV();
				const routes = { ...appleRoutes('v0.1.28'), [dl('v0.1.28', 'app-release.json', APPLE)]: { status } };
				const r = await indexReleases(keyless(kv), { fetchImpl: fakeFetch(routes), now: at(0) });
				assert.equal(r.health?.sources[APPLE]?.reason, reason);
				assert.equal(r.health?.sources[APPLE]?.okAt, undefined);
				assert.deepEqual((await readReleases(kvOf(kv))).seen[id], []);
			}
		});

		it('every other repo still waits for its files', async () => {
			for (const repo of ['AlUmmahNowDesktop', 'AlUmmahNowAndroid', TOOLS]) {
				const kv = new MemoryKV();
				const routes: Routes = { ...others, [feed()]: { status: 200, body: releaseList() }, [feed(repo)]: { status: 200, body: releaseList('v0.1.28') } };
				const r = await indexReleases(keyless(kv), { fetchImpl: fakeFetch(routes), now: at(0) });
				assert.equal(r.health?.sources[repo as typeof APPLE]?.reason, 'waiting', repo);
				assert.ok((await readReleases(kvOf(kv))).unpublished?.[`github:${repo}`]?.['v0.1.28'], repo);
			}
		});
	});

	it('behindReason compares with the newest tag each channel read cleanly, not with the index (a repo may have no entries)', () => {
		const id = `github:${TOOLS}`;
		const since = '2026-12-09T00:00:00.000Z';
		const q = (tag: string, reason = 'bad_signature', channel?: 'beta' | 'stable') => ({ source: id, repo: TOOLS as never, tag, reason, at: since, ...(channel ? { channel } : {}) });
		const doc = (seen: string[], quarantined: ReturnType<typeof q>[] = [], waiting: string[] = [], entries: Record<string, unknown> = {}) => ({
			seen: { [id]: seen },
			quarantined,
			unpublished: waiting.length ? { [id]: Object.fromEntries(waiting.map((t) => [t, { since, next: since, checks: 1 }])) } : undefined,
			entries: entries as never,
		});
		assert.deepEqual(behindReason(doc(['v2026.11.30.4', 'v2026.11.30.3'], [q('v2026.11.30.3')]), id), {}, 'an older quarantined tag is replaced');
		assert.deepEqual(behindReason(doc(['v2026.12.09', 'v2026.11.30.4'], [q('v2026.12.09')]), id), { stable: { reason: 'quarantined', detail: 'v2026.12.09: bad_signature' } });
		assert.deepEqual(behindReason(doc(['v0.1.2'], [q('v0.1.2', 'unknown_key')]), id), { stable: { reason: 'quarantined', detail: 'v0.1.2: unknown_key' } }, 'nothing read cleanly');
		// A quarantined tag no longer in the feed (a deleted mistag) doesn't count; with no feed read (releases/latest) it still does
		const mistag = doc(['v2026.12.99', 'v2026.11.30.4'], [q('v2026.12.99')]);
		assert.deepEqual(behindReason(mistag, id, ['v2026.11.30.4']), {});
		assert.equal(behindReason(mistag, id)?.stable?.reason, 'quarantined');
		// An Apple-like repo: v0.1.5 is missing files and older than v0.1.6 which was read (no entries at all)
		assert.deepEqual(behindReason(doc(['v0.1.6', 'v0.1.4'], [], ['v0.1.5']), id), {});
		assert.deepEqual(behindReason(doc(['v0.1.6'], [], ['v0.1.7', 'v0.1.8']), id), { stable: { reason: 'waiting', detail: `v0.1.8 since ${since}` } });
		assert.deepEqual(behindReason(doc([], [], []), id), {});
		// admin- git tags in a public feed never count, whatever their version (1.0.0 > 0.1.9)
		const desktop = 'github:AlUmmahNowDesktop';
		const withAdmin = { seen: { [desktop]: ['v0.1.9'] }, quarantined: [{ ...q('admin-windows-v1.0.0'), source: desktop }], unpublished: { [desktop]: { 'admin-windows-v1.0.1': { since, next: since, checks: 1 } } }, entries: {} };
		assert.deepEqual(behindReason(withAdmin, desktop), {});
		// A broken beta holds up the beta channel only; the channel comes from its (unverified) manifest, or a prerelease version
		assert.deepEqual(behindReason(doc(['v2026.11.30.4'], [q('v2026.12.09', 'unknown_key', 'beta')]), id), { beta: { reason: 'quarantined', detail: 'v2026.12.09: unknown_key' } });
		assert.deepEqual(behindReason(doc(['v1.2.0'], [q('v1.3.0-beta.1')]), id), { beta: { reason: 'quarantined', detail: 'v1.3.0-beta.1: bad_signature' } });
		// A clean beta newer than a stuck stable hotfix doesn't hide it (the index knows 2026.12.10 is beta)
		const betaEntry = { 'tools/windows/beta': { app: 'tools', platform: 'windows', channel: 'beta', repo: TOOLS, version: '2026.12.10', tag: 'v2026.12.10', private: false, history: [{ version: '2026.12.10', tag: 'v2026.12.10' }] } };
		assert.deepEqual(behindReason(doc(['v2026.12.10', 'v2026.12.09.1', 'v2026.11.30.4'], [q('v2026.12.09.1')], [], betaEntry), id), { stable: { reason: 'quarantined', detail: 'v2026.12.09.1: bad_signature' } });
		// A beta older than the newest stable is superseded for beta users too
		assert.deepEqual(behindReason(doc(['v2026.12.10', 'v2026.12.09'], [q('v2026.12.09', 'unknown_key', 'beta')]), id), {});
	});

	it('INDEX_REV rebuild: an index that saw .5–.7 without indexing them catches up in one run, keeps its key list, reports nothing old', async () => {
		const T0 = Date.parse('2026-12-09T18:47:00Z');
		const id = `github:${TOOLS}`;
		const keys = await keyRoutes(1, [release]);
		const rogue = await keyPair();
		// The old state (production-like): indexed up to .4 with key list serial 1, but .5–.7 already seen with no entry;
		// an old quarantine of .6 (it verifies now) and of .3 (still signed by an unknown key)
		async function oldState(withKeys: boolean) {
			const kv = new MemoryKV();
			await indexReleases(env(kv), { fetchImpl: fakeFetch({ ...others, [feed()]: { status: 200, body: releaseList('v2026.11.30.4') }, ...keys, ...(await signedRoutes('v2026.11.30.4', '2026.11.30.4', release)) }), now: () => new Date(T0 - 86400_000) });
			const old = JSON.parse(kv.values.get(RELEASES_KEY)!);
			old.rev = INDEX_REV - 1;
			old.seen[id] = ['v2026.11.30.7', 'v2026.11.30.6', 'v2026.11.30.5', 'v2026.11.30.4', 'v2026.11.30.3'];
			const q = (tag: string) => ({ source: id, repo: TOOLS, tag, reason: 'unknown_key', at: new Date(T0 - 9 * 86400_000).toISOString() });
			old.quarantined = [q('v2026.11.30.6'), q('v2026.11.30.3')];
			if (!withKeys) delete old.keys[TOOLS];
			kv.values.set(RELEASES_KEY, JSON.stringify(old));
			return { kv, acceptedAt: withKeys ? old.keys[TOOLS].acceptedAt : undefined };
		}
		const routes: Routes = {
			...others,
			// v2026.11.29: a published release with missing files
			[feed()]: { status: 200, body: releaseList('v2026.12.09', 'v2026.11.30.7', 'v2026.11.30.6', 'v2026.11.30.5', 'v2026.11.30.4', 'v2026.11.30.3', 'v2026.11.29') },
			...keys,
			...(await signedRoutes('v2026.11.30.3', '2026.11.30.3', rogue)),
			...(await signedRoutes('v2026.11.30.4', '2026.11.30.4', release)),
			...(await signedRoutes('v2026.11.30.5', '2026.11.30.5', release)),
			...(await signedRoutes('v2026.11.30.6', '2026.11.30.6', release)),
			...(await signedRoutes('v2026.11.30.7', '2026.11.30.7', release)),
			...(await signedRoutes('v2026.12.09', '2026.12.09', release)),
		};
		for (const withKeys of [true, false]) {
			const { kv, acceptedAt } = await oldState(withKeys);
			assert.equal((await readReleases(kv as unknown as KVNamespace)).entries[entryKey('tools', 'windows', 'stable')].version, '2026.11.30.4');
			const problems: unknown[] = [];
			const r = await indexReleases(env(kv), { fetchImpl: fakeFetch(routes), now: () => new Date(T0), onProblem: (p) => problems.push(p) });
			assert.deepEqual(problems, [], 'nothing old is reported again: including the still-bad .3');
			// Newest first
			assert.deepEqual(r.added.map((a) => a.tag), ['v2026.12.09', 'v2026.11.30.7', 'v2026.11.30.6', 'v2026.11.30.5', 'v2026.11.30.4']);
			const doc = await readReleases(kv as unknown as KVNamespace);
			assert.equal(doc.rev, INDEX_REV);
			const entry = doc.entries[entryKey('tools', 'windows', 'stable')];
			assert.deepEqual([entry.version, entry.signed], ['2026.12.09', true]);
			assert.deepEqual(entry.history.map((h) => h.version), ['2026.12.09', '2026.11.30.7', '2026.11.30.6', '2026.11.30.5', '2026.11.30.4']);
			// The key list is kept as it was, or (gone) accepted again before any tag is read in the same run
			assert.equal(doc.keys[TOOLS]?.serial, 1);
			if (acceptedAt) assert.equal(doc.keys[TOOLS]?.acceptedAt, acceptedAt);
			else assert.deepEqual(r.keyLists, [{ repo: TOOLS, serial: 1 }]);
			assert.deepEqual(doc.quarantined.map((q) => q.tag), ['v2026.11.30.3'], '.6 verifies now: no longer quarantined');
			assert.ok(doc.unpublished?.[id]?.['v2026.11.29'], 'the older incomplete release is retried quietly');
			assert.deepEqual((await readReleasesHealth(kv as unknown as KVNamespace))?.sources[TOOLS], { okAt: new Date(T0).toISOString(), via: 'feed' });
			// The next run has nothing to do
			const again = await indexReleases(env(kv), { fetchImpl: fakeFetch(routes), now: () => new Date(T0 + 3600_000), onProblem: (p) => problems.push(p) });
			assert.deepEqual([again.added, problems], [[], []]);
		}
	});

	it('a run reads at most TAG_READS_PER_RUN tags, newest first (subrequest budget); the next 10-minute tick reads the rest', async () => {
		const kv = new MemoryKV();
		const T0 = Date.parse('2026-12-09T18:50:00Z');
		const DESKTOP = 'AlUmmahNowDesktop';
		// More than one run reads: 6 Desktop tags (no keys yet: unsigned) and 6 Tools tags (signed)
		const desktop = Array.from({ length: 6 }, (_, i) => `v0.2.${i}`);
		const tools = Array.from({ length: 6 }, (_, i) => `v2026.12.${String(i + 1).padStart(2, '0')}`);
		const routes: Routes = {
			[feed(DESKTOP)]: { status: 200, body: releaseList(...[...desktop].reverse()) },
			[feed('AlUmmahNowApple')]: { status: 200, body: releaseList() },
			[feed('AlUmmahNowAndroid')]: { status: 200, body: releaseList() },
			[feed()]: { status: 200, body: releaseList(...[...tools].reverse()) },
			...(await keyRoutes(1, [release])),
		};
		for (const tag of desktop) routes[dl(tag, 'app-release.json', DESKTOP)] = { status: 200, body: enc.encode(JSON.stringify(manifest(DESKTOP, tag, tag.slice(1)))) };
		for (const tag of tools) Object.assign(routes, await signedRoutes(tag, tag.slice(1), release));
		const calls: string[] = [];
		await runReleaseIndexIfDue(env(kv) as never, undefined, { fetchImpl: fakeFetch(routes, calls), now: () => new Date(T0) });
		assert.equal(calls.filter((u) => u.endsWith('/app-release.json')).length, TAG_READS_PER_RUN);
		// Per tag: manifest and signature; per repo: the release list and the key list where there's a root key
		assert.ok(calls.length <= 2 * TAG_READS_PER_RUN + 4 + 2, `${calls.length} requests`);
		let health = await readReleasesHealth(kv as unknown as KVNamespace);
		assert.equal(health?.sources[DESKTOP]?.okAt, new Date(T0).toISOString());
		assert.equal(health?.sources[TOOLS]?.reason, 'deferred');
		// Newest first: Tools' latest release is in after the first run
		const doc = await readReleases(kv as unknown as KVNamespace);
		assert.equal(doc.entries[entryKey('tools', 'windows', 'stable')].version, '2026.12.06');
		assert.deepEqual(doc.seen[`github:${TOOLS}`], ['v2026.12.06', 'v2026.12.05']);
		const r = await runReleaseIndexIfDue(env(kv) as never, undefined, { fetchImpl: fakeFetch(routes), now: () => new Date(T0 + 10 * 60_000) });
		assert.deepEqual(r?.added.map((a) => a.tag), ['v2026.12.04', 'v2026.12.03', 'v2026.12.02', 'v2026.12.01']);
		health = await readReleasesHealth(kv as unknown as KVNamespace);
		assert.deepEqual(health?.sources[TOOLS], { okAt: new Date(T0 + 10 * 60_000).toISOString(), via: 'feed' });
		const after = await readReleases(kv as unknown as KVNamespace);
		assert.equal(after.entries[entryKey('tools', 'windows', 'stable')].version, '2026.12.06');
		assert.deepEqual(after.seen[`github:${TOOLS}`], [...tools].reverse(), 'seen stays newest first');
	});

	it('the 10-minute tick runs the index hourly, and 10 minutes after a passing failure; never while a run holds the marker', async () => {
		const kv = new MemoryKV();
		const T0 = Date.parse('2026-12-09T16:50:00Z');
		const min = (m: number) => () => new Date(T0 + m * 60_000);
		const keys = await keyRoutes(1, [release]);
		const ok: Routes = { ...others, [feed()]: { status: 200, body: releaseList('v2026.12.09') }, ...keys, ...(await signedRoutes('v2026.12.09', '2026.12.09', release)) };
		const limited: Routes = { ...ok, [feed()]: { status: 429 }, [latest()]: { status: 429 } };
		const runEnv = env(kv) as never;
		// No health yet: the first tick runs it
		assert.ok(await runReleaseIndexIfDue(runEnv, undefined, { fetchImpl: fakeFetch(limited), now: min(0) }));
		// 5 minutes on: too soon after the last run
		assert.equal(await runReleaseIndexIfDue(runEnv, undefined, { fetchImpl: fakeFetch(ok), now: min(5) }), null);
		const r = await runReleaseIndexIfDue(runEnv, undefined, { fetchImpl: fakeFetch(ok), now: min(10) });
		assert.deepEqual(r?.added.map((a) => a.tag), ['v2026.12.09']);
		// Caught up: nothing until the hour
		assert.equal(await runReleaseIndexIfDue(runEnv, undefined, { fetchImpl: fakeFetch(ok), now: min(20) }), null);
		assert.equal(await runReleaseIndexIfDue(runEnv, undefined, { fetchImpl: fakeFetch(ok), now: min(60) }), null);
		assert.ok(await runReleaseIndexIfDue(runEnv, undefined, { fetchImpl: fakeFetch(ok), now: min(70) }));
		// Another run holds the marker: skipped, and its marker is left alone
		kv.values.set('releases:running', 'another-run');
		const skipped = await runReleaseIndexIfDue(runEnv, undefined, { fetchImpl: fakeFetch(ok), now: min(130) });
		assert.equal(skipped?.skipped, 'running');
		assert.equal(kv.values.get('releases:running'), 'another-run');
		// A refused key list doesn't hurry it: only the hourly run
		const kv2 = new MemoryKV();
		kv2.values.set(HEALTH_KEY, JSON.stringify({ runAt: new Date(T0).toISOString(), sources: { [TOOLS]: { failedAt: new Date(T0).toISOString(), reason: 'key_list_not_accepted', failingSince: new Date(T0).toISOString() } } }));
		assert.equal(await runReleaseIndexIfDue(env(kv2) as never, undefined, { fetchImpl: fakeFetch(ok), now: min(30) }), null);
		assert.ok(await runReleaseIndexIfDue(env(kv2) as never, undefined, { fetchImpl: fakeFetch(ok), now: min(60) }));
	});

	describe('the release feed check between hourly runs', () => {
		const T0 = Date.parse('2026-12-26T08:00:00Z');
		const min = (m: number) => () => new Date(T0 + m * 60_000);
		const REPOS = ['AlUmmahNowDesktop', TOOLS, 'AlUmmahNowApple', 'AlUmmahNowAndroid'];
		/** GitHub's Atom feeds: an ETag per text, 304 for the one that was sent; `status` replaces a repo's answer */
		function github(routes: Routes, feeds: Record<string, string[]>, status: Record<string, number> = {}, etag = (text: string) => `W/"${text.length}-${text.slice(-60)}"`) {
			const calls: string[] = [];
			const inner = fakeFetch(routes, calls);
			const answers: number[] = [];
			const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
				const repo = REPOS.find((r) => String(input) === atomFeed(r));
				if (!repo) return inner(input, init);
				calls.push(String(input));
				const text = atom(repo, feeds[repo] ?? []);
				const tag = etag(text);
				const code = status[repo] ?? ((init?.headers as Record<string, string>)['If-None-Match'] === tag ? 304 : 200);
				answers.push(code);
				return new Response(code === 200 ? text : null, { status: code, headers: { etag: tag } });
			}) as typeof fetch;
			return { fetchImpl, calls, answers };
		}
		const toolsVersion = async (kv: MemoryKV) => (await readReleases(kv as unknown as KVNamespace)).entries[entryKey('tools', 'windows', 'stable')]?.version;
		/** An index that ran at T0 and followed every feed at T0 + 10 minutes, with v2026.12.25 out */
		async function settled() {
			const kv = new MemoryKV();
			const routes: Routes = { ...others, [feed()]: { status: 200, body: releaseList('v2026.12.25') }, ...(await keyRoutes(1, [release])), ...(await signedRoutes('v2026.12.25', '2026.12.25', release)) };
			const feeds: Record<string, string[]> = { [TOOLS]: ['v2026.12.25'] };
			const gh = github(routes, feeds);
			assert.ok(await runReleaseIndexIfDue(env(kv) as never, undefined, { fetchImpl: gh.fetchImpl, now: min(0) }));
			assert.equal(gh.answers.length, 0, 'the hourly run does not check the feeds');
			assert.ok(await runReleaseIndexIfDue(env(kv) as never, undefined, { fetchImpl: gh.fetchImpl, now: min(10) }), 'no marks yet: followed once');
			assert.deepEqual(gh.answers, [200, 200, 200, 200]);
			const publish = async (tag: string) => {
				feeds[TOOLS] = [tag, ...feeds[TOOLS]];
				routes[feed()] = { status: 200, body: releaseList(...feeds[TOOLS]) };
				Object.assign(routes, await signedRoutes(tag, tag.slice(1), release));
			};
			return { kv, routes, feeds, publish };
		}

		it('offers a new release on the next tick, once', async () => {
			const { kv, routes, feeds, publish } = await settled();
			await publish('v2026.12.26');
			const r = await runReleaseIndexIfDue(env(kv) as never, undefined, { fetchImpl: github(routes, feeds).fetchImpl, now: min(20) });
			assert.deepEqual(r?.added.map((a) => [a.tag, a.signed]), [['v2026.12.26', true]]);
			assert.equal(await toolsVersion(kv), '2026.12.26');
			assert.equal(await runReleaseIndexIfDue(env(kv) as never, undefined, { fetchImpl: github(routes, feeds).fetchImpl, now: min(30) }), null);
		});

		it('unchanged feeds cost four conditional requests: no manifest, key list or REST API read, and no write', async () => {
			const { kv, routes, feeds } = await settled();
			kv.ops.length = 0;
			const gh = github(routes, feeds);
			for (const m of [20, 30, 40, 50, 60]) assert.equal(await runReleaseIndexIfDue(env(kv) as never, undefined, { fetchImpl: gh.fetchImpl, now: min(m) }), null);
			assert.deepEqual(gh.answers, Array(20).fill(304));
			assert.deepEqual([...new Set(gh.calls)], REPOS.map(atomFeed));
			assert.deepEqual(kv.ops, []);
			// An ETag that changes on its own, with the same text, is no change
			const drift = github(routes, feeds, {}, () => `W/"${crypto.randomUUID()}"`);
			assert.equal(await runReleaseIndexIfDue(env(kv) as never, undefined, { fetchImpl: drift.fetchImpl, now: min(64) }), null);
			assert.deepEqual(drift.answers, [200, 200, 200, 200]);
			assert.deepEqual(kv.ops, []);
		});

		it('a rate limit stops the check at once and is asked again on the next tick; the hourly run is not held up', async () => {
			const { kv, routes, feeds, publish } = await settled();
			await publish('v2026.12.26');
			const marks = kv.values.get(FEEDS_KEY);
			// Desktop's feed changed too, before the limit: nothing is followed into it
			const changed = { ...feeds, AlUmmahNowDesktop: ['v9.9.9'] };
			for (const [i, code] of [429, 429, 429, 429].entries()) {
				const gh = github(routes, changed, { [TOOLS]: code });
				assert.equal(await runReleaseIndexIfDue(env(kv) as never, undefined, { fetchImpl: gh.fetchImpl, now: min(20 + i * 10) }), null);
				assert.deepEqual(gh.calls, [atomFeed('AlUmmahNowDesktop'), atomFeed(TOOLS)]);
			}
			assert.equal(kv.values.get(FEEDS_KEY), marks);
			assert.equal((await readReleasesHealth(kv as unknown as KVNamespace))?.sources[TOOLS]?.reason, undefined);
			const hourly = await runReleaseIndexIfDue(env(kv) as never, undefined, { fetchImpl: github(routes, feeds, { [TOOLS]: 429 }).fetchImpl, now: min(70) });
			assert.deepEqual(hourly?.added.map((a) => a.tag), ['v2026.12.26']);
		});

		it('a rate limit in the run a change started: the 10-minute catch-up reads it, as after any run', async () => {
			const { kv, routes, feeds, publish } = await settled();
			await publish('v2026.12.26');
			const limited: Routes = { ...routes, [feed()]: { status: 429 }, [latest()]: { status: 429 } };
			assert.deepEqual((await runReleaseIndexIfDue(env(kv) as never, undefined, { fetchImpl: github(limited, feeds).fetchImpl, now: min(20) }))?.added, []);
			const r = await runReleaseIndexIfDue(env(kv) as never, undefined, { fetchImpl: github(routes, feeds).fetchImpl, now: min(30) });
			assert.deepEqual(r?.added.map((a) => a.tag), ['v2026.12.26']);
		});

		it('a feed that cannot be read hides no other repo; a run that was skipped is followed again', async () => {
			const { kv, routes, feeds, publish } = await settled();
			await publish('v2026.12.26');
			const marks = kv.values.get(FEEDS_KEY);
			kv.values.set('releases:running', 'another-run');
			const skipped = await runReleaseIndexIfDue(env(kv) as never, undefined, { fetchImpl: github(routes, feeds, { AlUmmahNowDesktop: 502 }).fetchImpl, now: min(20) });
			assert.equal(skipped?.skipped, 'running');
			assert.equal(kv.values.get(FEEDS_KEY), marks);
			kv.values.delete('releases:running');
			const r = await runReleaseIndexIfDue(env(kv) as never, undefined, { fetchImpl: github(routes, feeds, { AlUmmahNowDesktop: 502 }).fetchImpl, now: min(30) });
			assert.deepEqual(r?.added.map((a) => a.tag), ['v2026.12.26']);
		});

		it('a changed feed does not loosen the checks: a badly signed release is quarantined, a bare tag is not indexed', async () => {
			const { kv, routes, feeds, publish } = await settled();
			await publish('v2026.12.26');
			Object.assign(routes, await signedRoutes('v2026.12.26', '2026.12.26', next));
			const r = await runReleaseIndexIfDue(env(kv) as never, undefined, { fetchImpl: github(routes, feeds).fetchImpl, now: min(20) });
			assert.deepEqual(r?.problems.map((p) => p.reason), ['unknown_key']);
			feeds[TOOLS] = ['v2026.12.27', ...feeds[TOOLS]];
			const bare = await runReleaseIndexIfDue(env(kv) as never, undefined, { fetchImpl: github(routes, feeds).fetchImpl, now: min(30) });
			assert.deepEqual(bare?.added, []);
			assert.equal(await toolsVersion(kv), '2026.12.25');
		});
	});

	it('a key list that cannot be read, or is refused, stops the repo: a new tag is neither indexed nor marked seen', async () => {
		const T0 = Date.parse('2026-12-09T16:50:00Z');
		const keys = await keyRoutes(1, [release]);
		const before: Routes = { ...others, [feed()]: { status: 200, body: releaseList('v2026.11.30.4') }, ...keys, ...(await signedRoutes('v2026.11.30.4', '2026.11.30.4', release)) };
		const withNew: Routes = { ...before, [feed()]: { status: 200, body: releaseList('v2026.12.09', 'v2026.11.30.4') }, ...(await signedRoutes('v2026.12.09', '2026.12.09', release)) };
		const list = keyList(2, [release], [release.keyId]);
		const cases: [string, Routes, string][] = [
			['502', { ...withNew, [dl('update-keys', 'update-keys.json')]: { status: 502 } }, 'key_list_unreadable'],
			['refused', { ...withNew, [dl('update-keys', 'update-keys.json')]: { status: 200, body: list }, [dl('update-keys', 'update-keys.json.sig')]: { status: 200, body: await signText(list, release) } }, 'key_list_unknown_key'],
		];
		for (const [name, routes, reason] of cases) {
			const kv = new MemoryKV();
			await indexReleases(env(kv), { fetchImpl: fakeFetch(before), now: () => new Date(T0 - 3600_000) });
			const calls: string[] = [];
			const r = await indexReleases(env(kv), { fetchImpl: fakeFetch(routes, calls), now: () => new Date(T0) });
			assert.deepEqual(r.added, [], name);
			assert.ok(!calls.some((u) => u.includes('/v2026.12.09/')), `${name}: no manifest read under the old keys`);
			const doc = await readReleases(kv as unknown as KVNamespace);
			assert.ok(!doc.seen[`github:${TOOLS}`]?.includes('v2026.12.09'), `${name}: not seen, read once the list is back`);
			assert.equal((await readReleasesHealth(kv as unknown as KVNamespace))?.sources[TOOLS]?.reason, reason);
			// The list is back: the tag is read
			assert.deepEqual((await indexReleases(env(kv), { fetchImpl: fakeFetch(withNew), now: () => new Date(T0 + 600_000) })).added.map((a) => a.tag), ['v2026.12.09'], name);
		}
	});

	it('rotation: a tag signed by a key the old list lacks is quarantined once, and read again when the new list is accepted (or on Refresh now)', async () => {
		const T0 = Date.parse('2026-12-09T16:50:00Z');
		const old = await keyRoutes(1, [release]);
		const rotated = await keyRoutes(2, [release, next]);
		const base: Routes = { ...others, [feed()]: { status: 200, body: releaseList('v2026.12.09', 'v2026.11.30.4') }, ...(await signedRoutes('v2026.11.30.4', '2026.11.30.4', release)), ...(await signedRoutes('v2026.12.09', '2026.12.09', next)) };
		const kv = new MemoryKV();
		const problems: { tag: string; reason: string }[] = [];
		// CI signed with the new key before the new list was published
		await indexReleases(env(kv), { fetchImpl: fakeFetch({ ...base, ...old }), now: () => new Date(T0), onProblem: (p) => problems.push(p) });
		assert.deepEqual(problems.map((p) => `${p.tag}:${p.reason}`), ['v2026.12.09:unknown_key']);
		assert.ok((await readReleases(kv as unknown as KVNamespace)).seen[`github:${TOOLS}`]?.includes('v2026.12.09'));
		// The new list: accepted, and the tag is read again in the same run
		const r = await indexReleases(env(kv), { fetchImpl: fakeFetch({ ...base, ...rotated }), now: () => new Date(T0 + 3600_000), onProblem: (p) => problems.push(p) });
		assert.deepEqual(r.keyLists, [{ repo: TOOLS, serial: 2 }]);
		assert.deepEqual(r.added.map((a) => a.tag), ['v2026.12.09']);
		const doc = await readReleases(kv as unknown as KVNamespace);
		assert.equal(doc.entries[entryKey('tools', 'windows', 'stable')].version, '2026.12.09');
		assert.deepEqual(doc.quarantined, [], 'it verifies now');
		assert.equal(problems.length, 1, 'reported once');

		// A wedge left by an earlier build (new list accepted, the tag still quarantined and seen): Refresh now reads it
		const kv2 = new MemoryKV();
		await indexReleases(env(kv2), { fetchImpl: fakeFetch({ ...base, ...rotated, [feed()]: { status: 200, body: releaseList('v2026.11.30.4') } }), now: () => new Date(T0) });
		const stuck = JSON.parse(kv2.values.get(RELEASES_KEY)!);
		stuck.seen[`github:${TOOLS}`] = ['v2026.12.09', 'v2026.11.30.4'];
		stuck.quarantined = [{ source: `github:${TOOLS}`, repo: TOOLS, tag: 'v2026.12.09', reason: 'unknown_key', at: new Date(T0).toISOString() }];
		kv2.values.set(RELEASES_KEY, JSON.stringify(stuck));
		assert.deepEqual((await indexReleases(env(kv2), { fetchImpl: fakeFetch({ ...base, ...rotated }), now: () => new Date(T0 + 600_000) })).added, [], 'a normal run leaves it');
		const refreshed = await indexReleases(env(kv2), { fetchImpl: fakeFetch({ ...base, ...rotated }), now: () => new Date(T0 + 1200_000), recheckUnpublished: true });
		assert.deepEqual(refreshed.added.map((a) => a.tag), ['v2026.12.09']);
	});

	it('admin- tags in the Desktop and Apple release lists never make them stale, and releases/latest never names one', async () => {
		const kv = new MemoryKV();
		const T0 = Date.parse('2026-12-09T10:50:00Z');
		const routes: Routes = {
			[feed('AlUmmahNowDesktop')]: { status: 200, body: releaseList('admin-windows-v1.0.0', 'v0.1.9') },
			[dl('v0.1.9', 'app-release.json', 'AlUmmahNowDesktop')]: { status: 200, body: enc.encode(JSON.stringify(manifest('AlUmmahNowDesktop', 'v0.1.9', '0.1.9'))) },
			[feed('AlUmmahNowApple')]: { status: 200, body: releaseList('admin-v1.0.0', 'v0.1.6') },
			[dl('v0.1.6', 'SHA256SUMS.txt', 'AlUmmahNowApple')]: { status: 200, body: 'sums' },
			[feed('AlUmmahNowAndroid')]: { status: 200, body: releaseList() },
			[feed()]: { status: 200, body: releaseList() },
			...(await keyRoutes(1, [release])),
		};
		const calls: string[] = [];
		for (let h = 0; h <= 7; h++) await indexReleases(env(kv), { fetchImpl: fakeFetch(routes, calls), now: () => new Date(T0 + h * 3600_000) });
		assert.ok(!calls.some((u) => u.includes('/admin-')), 'never looked at');
		const doc = await readReleases(kv as unknown as KVNamespace);
		assert.equal(doc.unpublished, undefined);
		const health = await readReleasesHealth(kv as unknown as KVNamespace);
		assert.equal(indexStaleness(health, new Date(T0 + 7 * 3600_000)).stale, false);
		for (const bad of ['https://github.com/Al-Ummah-Now/AlUmmahNowDesktop/releases/tag/admin-windows-v1.0.0', 'http://github.com/Al-Ummah-Now/AlUmmahNowDesktop/releases/tag/v0.1.9', 'https://github.com:8443/Al-Ummah-Now/AlUmmahNowDesktop/releases/tag/v0.1.9']) {
			assert.equal(tagFromLatestRedirect(bad, 'AlUmmahNowDesktop'), null, bad);
		}
	});

	it('a tag newer than anything read cleanly is looked at hourly (no Refresh now needed); an old abandoned one less often', async () => {
		const kv = new MemoryKV();
		const T0 = Date.parse('2026-12-09T10:50:00Z');
		const at = (h: number) => () => new Date(T0 + h * 3600_000);
		const keys = await keyRoutes(1, [release]);
		const incomplete: Routes = { ...others, [feed()]: { status: 200, body: releaseList('v2026.12.09', 'v2026.11.30.4', 'v2026.11.29') }, ...keys, ...(await signedRoutes('v2026.11.30.4', '2026.11.30.4', release)) };
		for (let h = 0; h <= 3; h++) await indexReleases(env(kv), { fetchImpl: fakeFetch(incomplete), now: at(h) });
		const waiting = (await readReleases(kv as unknown as KVNamespace)).unpublished?.[`github:${TOOLS}`];
		// Looked at in the h3 run: next in an hour (the cron's few minutes of slack), not 4 h as the backoff would have it
		assert.equal(waiting?.['v2026.12.09']?.next, new Date(at(4)().getTime() - 5 * 60_000).toISOString(), 'hourly, not doubling');
		assert.ok(Date.parse(waiting?.['v2026.11.29']?.next ?? '') > at(5)().getTime(), 'the old incomplete release backs off');
		// Published half an hour later: the next hourly run has it
		const published = { ...incomplete, ...(await signedRoutes('v2026.12.09', '2026.12.09', release)) };
		const r = await indexReleases(env(kv), { fetchImpl: fakeFetch(published), now: at(4) });
		assert.deepEqual(r.added.map((a) => a.tag), ['v2026.12.09']);
	});

	it('read only through releases/latest: stable stays fresh, the beta channel (prereleases) goes stale after 6 h with the feed’s reason', async () => {
		const kv = new MemoryKV();
		const T0 = Date.parse('2026-12-09T10:50:00Z');
		const at = (h: number) => () => new Date(T0 + h * 3600_000);
		const keys = await keyRoutes(1, [release]);
		const ok: Routes = { ...others, [feed()]: { status: 200, body: releaseList('v2026.11.30.4') }, ...keys, ...(await signedRoutes('v2026.11.30.4', '2026.11.30.4', release)) };
		await indexReleases(env(kv), { fetchImpl: fakeFetch(ok), now: at(0) });
		const redirect = { status: 302, headers: { location: 'https://github.com/Al-Ummah-Now/AlUmmahNowTools/releases/tag/v2026.11.30.4' } };
		const latestOnly: Routes = { ...ok, [feed()]: { status: 503 }, [latest()]: redirect };
		for (let h = 1; h <= 6; h++) await indexReleases(env(kv), { fetchImpl: fakeFetch(latestOnly), now: at(h) });
		const health = await readReleasesHealth(kv as unknown as KVNamespace);
		const tools = health?.sources[TOOLS];
		assert.deepEqual([tools?.okAt, tools?.via, tools?.reason, tools?.failingSince], [at(6)().toISOString(), 'latest', 'feed_http_503', at(1)().toISOString()], 'the feed failure stays on the record');
		assert.deepEqual(tools?.beta, { okAt: at(0)().toISOString(), failedAt: at(6)().toISOString(), reason: 'feed_http_503', failingSince: at(1)().toISOString() });
		assert.equal(indexStaleness(health, at(6)(), [TOOLS], 'stable').stale, false);
		assert.deepEqual(indexStaleness(health, at(6)(), [TOOLS], 'beta').repos, [{ repo: TOOLS, channel: 'beta', since: at(0)().toISOString(), reason: 'feed_http_503', detail: null }]);
		assert.deepEqual(indexStaleness(health, at(6)()).repos.map((r) => [r.repo, r.channel]), [[TOOLS, 'beta']], 'the admin page shows it');
		assert.equal(indexStaleness(health, at(5)(), [TOOLS], 'beta').stale, false);
		// A passing failure: the 10-minute tick tries the feed again
		assert.ok(await runReleaseIndexIfDue(env(kv) as never, undefined, { fetchImpl: fakeFetch(ok), now: () => new Date(T0 + 6 * 3600_000 + 10 * 60_000) }));
		const back = await readReleasesHealth(kv as unknown as KVNamespace);
		assert.deepEqual(back?.sources[TOOLS], { okAt: new Date(T0 + 6 * 3600_000 + 10 * 60_000).toISOString(), via: 'feed' });
	});

	it('a broken beta holds up the beta channel only; stable and beta both read in full clear it', async () => {
		const kv = new MemoryKV();
		const T0 = Date.parse('2026-12-09T10:50:00Z');
		const at = (h: number) => () => new Date(T0 + h * 3600_000);
		const keys = await keyRoutes(1, [release]);
		const rogue = await keyPair();
		const ok: Routes = { ...others, [feed()]: { status: 200, body: releaseList('v2026.11.30.4') }, ...keys, ...(await signedRoutes('v2026.11.30.4', '2026.11.30.4', release)) };
		await indexReleases(env(kv), { fetchImpl: fakeFetch(ok), now: at(0) });
		const broken: Routes = { ...ok, [feed()]: { status: 200, body: releaseList('v2026.12.10', 'v2026.11.30.4') }, ...(await signedWith('v2026.12.10', '2026.12.10', { channel: 'beta' }, rogue)) };
		for (let h = 1; h <= 6; h++) await indexReleases(env(kv), { fetchImpl: fakeFetch(broken), now: at(h) });
		const health = await readReleasesHealth(kv as unknown as KVNamespace);
		assert.equal(health?.sources[TOOLS]?.okAt, at(6)().toISOString(), 'stable is read in full');
		assert.equal(health?.sources[TOOLS]?.beta?.detail, 'v2026.12.10: unknown_key');
		assert.equal(indexStaleness(health, at(6)(), [TOOLS], 'stable').stale, false);
		assert.equal(indexStaleness(health, at(6)(), [TOOLS], 'beta').stale, true);
		const fixed: Routes = { ...broken, [feed()]: { status: 200, body: releaseList('v2026.12.10.1', 'v2026.12.10', 'v2026.11.30.4') }, ...(await signedWith('v2026.12.10.1', '2026.12.10.1', { channel: 'beta' }, release)) };
		await indexReleases(env(kv), { fetchImpl: fakeFetch(fixed), now: at(7) });
		assert.deepEqual((await readReleasesHealth(kv as unknown as KVNamespace))?.sources[TOOLS], { okAt: at(7)().toISOString(), via: 'feed' });
	});

	it('beta and stable rebuild across the per-run cap without clobbering each other; the newest manifest’s yanks apply first', async () => {
		const kv = new MemoryKV();
		const T0 = Date.parse('2026-12-09T10:50:00Z');
		const keys = await keyRoutes(1, [release]);
		const stable = ['v2026.12.01', 'v2026.12.02', 'v2026.12.03', 'v2026.12.04', 'v2026.12.05', 'v2026.12.06'];
		const beta = ['v2026.12.06.1', 'v2026.12.06.2', 'v2026.12.06.3', 'v2026.12.06.4'];
		const routes: Routes = { ...others, [feed()]: { status: 200, body: releaseList(...[...stable, ...beta].sort().reverse()) }, ...keys };
		for (const t of stable) Object.assign(routes, await signedWith(t, t.slice(1), t === 'v2026.12.06' ? { yanked: ['2026.12.05'] } : {}, release));
		for (const t of beta) Object.assign(routes, await signedWith(t, t.slice(1), { channel: 'beta' }, release));
		const r1 = await indexReleases(env(kv), { fetchImpl: fakeFetch(routes), now: () => new Date(T0) });
		// 8 read: the 4 betas, .06, .05 (refused: .06 yanks it, and .06 was read first), .04, .03
		assert.deepEqual(r1.added.map((x) => x.tag), ['v2026.12.06.4', 'v2026.12.06.3', 'v2026.12.06.2', 'v2026.12.06.1', 'v2026.12.06', 'v2026.12.04', 'v2026.12.03']);
		let doc = await readReleases(kv as unknown as KVNamespace);
		assert.equal(doc.entries[entryKey('tools', 'windows', 'beta')].version, '2026.12.06.4');
		assert.equal(doc.entries[entryKey('tools', 'windows', 'stable')].version, '2026.12.06');
		assert.ok(doc.keys[TOOLS]?.yanked.includes('2026.12.05'), 'the newest stable manifest’s yank is in before the older releases');
		assert.deepEqual(doc.quarantined.map((q) => `${q.tag}:${q.reason}`), ['v2026.12.05:yanked']);
		await indexReleases(env(kv), { fetchImpl: fakeFetch(routes), now: () => new Date(T0 + 600_000) });
		doc = await readReleases(kv as unknown as KVNamespace);
		assert.equal(doc.entries[entryKey('tools', 'windows', 'beta')].version, '2026.12.06.4');
		assert.equal(doc.entries[entryKey('tools', 'windows', 'stable')].version, '2026.12.06');
		assert.deepEqual(doc.seen[`github:${TOOLS}`], [...stable, ...beta].sort().reverse());
		assert.deepEqual((await readReleasesHealth(kv as unknown as KVNamespace))?.sources[TOOLS], { okAt: new Date(T0 + 600_000).toISOString(), via: 'feed' });
	});

	it('INDEX_REV rebuild keeps a revoked key and a yanked version (from the key list and from an earlier manifest) refused', async () => {
		const kv = new MemoryKV();
		const T0 = Date.parse('2026-12-09T18:50:00Z');
		const retired = await keyPair();
		// Serial 2 revokes the retired key and yanks .6; an earlier manifest yanked .7
		const keys = await keyRoutes(2, [release], [retired.keyId], ['2026.11.30.6']);
		await indexReleases(env(kv), { fetchImpl: fakeFetch({ ...others, [feed()]: { status: 200, body: releaseList() }, ...keys }), now: () => new Date(T0 - 86400_000) });
		const old = JSON.parse(kv.values.get(RELEASES_KEY)!);
		old.rev = INDEX_REV - 1;
		old.keys[TOOLS].yanked = [...old.keys[TOOLS].yanked, '2026.11.30.7'];
		kv.values.set(RELEASES_KEY, JSON.stringify(old));
		const routes: Routes = {
			...others,
			[feed()]: { status: 200, body: releaseList('v2026.12.09', 'v2026.11.30.7', 'v2026.11.30.6', 'v2026.11.30.5') },
			...keys,
			...(await signedRoutes('v2026.11.30.5', '2026.11.30.5', retired)),
			...(await signedRoutes('v2026.11.30.6', '2026.11.30.6', release)),
			...(await signedRoutes('v2026.11.30.7', '2026.11.30.7', release)),
			...(await signedRoutes('v2026.12.09', '2026.12.09', release)),
		};
		const r = await indexReleases(env(kv), { fetchImpl: fakeFetch(routes), now: () => new Date(T0) });
		assert.deepEqual(r.added.map((a) => a.tag), ['v2026.12.09']);
		const doc = await readReleases(kv as unknown as KVNamespace);
		assert.deepEqual(doc.entries[entryKey('tools', 'windows', 'stable')].history.map((h) => h.version), ['2026.12.09']);
		assert.deepEqual(doc.quarantined.map((q) => `${q.tag}:${q.reason}`).sort(), ['v2026.11.30.5:unknown_key', 'v2026.11.30.6:yanked', 'v2026.11.30.7:yanked']);
		assert.deepEqual([doc.keys[TOOLS]?.revoked, doc.keys[TOOLS]?.yanked], [[retired.keyId], ['2026.11.30.6', '2026.11.30.7']]);
	});

	it('the run holds its marker (900 s, its own token) until the health record is written; run.ts writes nothing after', async () => {
		const kv = new MemoryKV();
		const keys = await keyRoutes(1, [release]);
		const ok: Routes = { ...others, [feed()]: { status: 200, body: releaseList('v2026.12.09') }, ...keys, ...(await signedRoutes('v2026.12.09', '2026.12.09', release)) };
		await runReleaseIndex(env(kv) as never, undefined, { fetchImpl: fakeFetch(ok), now: () => new Date('2026-12-09T16:50:00Z') });
		const ops = kv.ops.filter((o) => o.endsWith('releases:running') || o.endsWith(HEALTH_KEY) || o.endsWith(RELEASES_KEY));
		assert.deepEqual(ops, ['put:releases:running', `put:${RELEASES_KEY}`, `put:${HEALTH_KEY}`, 'delete:releases:running']);
		assert.deepEqual(kv.putOptions.get('releases:running'), { expirationTtl: 900 });
		// A run that outlived its marker leaves the next run's alone
		const kv2 = new MemoryKV();
		const slow = (async (input: RequestInfo | URL) => {
			if (String(input) === feed()) kv2.values.set('releases:running', 'the-next-run');
			return fakeFetch(ok)(input);
		}) as typeof fetch;
		await indexReleases(env(kv2), { fetchImpl: slow, now: () => new Date('2026-12-09T16:50:00Z') });
		assert.equal(kv2.values.get('releases:running'), 'the-next-run');
	});

	it('a stale index opens one Errors item with the reason, and the first full read resolves it once', async () => {
		const kv = new MemoryKV();
		const T0 = Date.parse('2026-12-09T10:47:00Z');
		const at = (h: number) => () => new Date(T0 + h * 3600_000);
		const keys = await keyRoutes(1, [release]);
		const ok: Routes = { ...others, [feed()]: { status: 200, body: releaseList('v2026.11.30.4') }, ...keys, ...(await signedRoutes('v2026.11.30.4', '2026.11.30.4', release)) };
		const limited: Routes = { ...ok, [feed()]: { status: 429 }, [latest()]: { status: 429 } };
		const posted: Array<{ events?: Array<{ action?: { key?: string; title?: string }; message?: string }>; resolved?: Array<{ key: string }> }> = [];
		const original = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input) === 'https://errors.test/ingest') posted.push(JSON.parse(String(init?.body)));
			return new Response('{}', { status: 200 });
		}) as typeof fetch;
		const runEnv = { ...env(kv), ERRORS_INGEST_URL: 'https://errors.test/ingest', INTERNAL_API_KEY: 'k' } as never;
		const items = () => posted.flatMap((b) => b.events ?? []).filter((e) => e.action?.key === STALE_ITEM_KEY);
		const resolved = () => posted.flatMap((b) => b.resolved ?? []).filter((r) => r.key === STALE_ITEM_KEY);
		try {
			await runReleaseIndex(runEnv, undefined, { fetchImpl: fakeFetch(ok), now: at(0) });
			for (let h = 1; h <= 5; h++) await runReleaseIndex(runEnv, undefined, { fetchImpl: fakeFetch(limited), now: at(h) });
			await new Promise((r) => setTimeout(r, 0));
			assert.equal(items().length, 0, 'five hours: not stale yet');
			await runReleaseIndex(runEnv, undefined, { fetchImpl: fakeFetch(limited), now: at(6) });
			await new Promise((r) => setTimeout(r, 0));
			assert.equal(items().length, 1);
			assert.equal(items()[0].action?.title, 'App release index is stale');
			assert.match(items()[0].message ?? '', /AlUmmahNowTools \(last read in full 2026-12-09T10:47:00.000Z; rate_limited\)/);
			assert.ok((await readReleasesHealth(kv as unknown as KVNamespace))?.staleReportedAt);
			await runReleaseIndex(runEnv, undefined, { fetchImpl: fakeFetch(ok), now: at(7) });
			await runReleaseIndex(runEnv, undefined, { fetchImpl: fakeFetch(ok), now: at(8) });
			await new Promise((r) => setTimeout(r, 0));
			assert.equal(resolved().length, 1, 'resolved once, not every run');
			assert.equal((await readReleasesHealth(kv as unknown as KVNamespace))?.staleReportedAt, undefined);
		} finally {
			globalThis.fetch = original;
		}
	});

	it('a rate limit between two releases/latest-only runs keeps beta’s own last full read: beta still goes stale 6 h after it', async () => {
		const kv = new MemoryKV();
		const T0 = Date.parse('2026-12-09T10:50:00Z');
		const at = (h: number) => () => new Date(T0 + h * 3600_000);
		const keys = await keyRoutes(1, [release]);
		const ok: Routes = { ...others, [feed()]: { status: 200, body: releaseList('v2026.11.30.4') }, ...keys, ...(await signedRoutes('v2026.11.30.4', '2026.11.30.4', release)) };
		const latestOnly: Routes = { ...ok, [feed()]: { status: 503 }, [latest()]: { status: 302, headers: { location: 'https://github.com/Al-Ummah-Now/AlUmmahNowTools/releases/tag/v2026.11.30.4' } } };
		const limited: Routes = { ...ok, [feed()]: { status: 429 }, [latest()]: { status: 429 } };
		await indexReleases(env(kv), { fetchImpl: fakeFetch(ok), now: at(0) });
		await indexReleases(env(kv), { fetchImpl: fakeFetch(latestOnly), now: at(1) });
		await indexReleases(env(kv), { fetchImpl: fakeFetch(limited), now: at(2) });
		const mid = (await readReleasesHealth(kv as unknown as KVNamespace))?.sources[TOOLS];
		assert.deepEqual([mid?.reason, mid?.beta?.okAt, mid?.beta?.reason], ['rate_limited', at(0)().toISOString(), 'rate_limited'], 'beta kept through the whole-repo failure');
		for (let h = 3; h <= 6; h++) await indexReleases(env(kv), { fetchImpl: fakeFetch(latestOnly), now: at(h) });
		const health = await readReleasesHealth(kv as unknown as KVNamespace);
		assert.equal(health?.sources[TOOLS]?.beta?.okAt, at(0)().toISOString(), 'not stable’s okAt');
		assert.deepEqual(indexStaleness(health, at(6)(), [TOOLS], 'beta').repos.map((r) => [r.channel, r.since]), [['beta', at(0)().toISOString()]]);
		assert.equal(indexStaleness(health, at(6)(), [TOOLS], 'stable').stale, false);
		// The cron then stops: stable reads as "not run", not as the feed's old reason
		assert.deepEqual(indexStaleness(health, at(13)(), [TOOLS], 'stable').repos.map((r) => [r.channel, r.reason]), [[null, 'not_run']]);
	});

	it('an accepted newer key list requeues key quarantines of every source of the repo (github: and admin: share it)', async () => {
		const kv = new MemoryKV();
		const DESK = 'AlUmmahNowDesktop';
		const T0 = Date.parse('2026-12-09T10:50:00Z');
		const tag = 'admin-windows-v1.5.0';
		const bytes = enc.encode(JSON.stringify(manifest(DESK, tag, '1.5.0', { artifacts: [{ app: 'admin', platform: 'windows', arch: 'x64', kind: 'msix', url: `r2://app-releases/${DESK}/${tag}/a.msix`, sha256: 'c'.repeat(64), size: 10 }] })));
		const files = async (list: Uint8Array): Promise<Record<string, Uint8Array | string>> => ({
			[`app-releases/${DESK}/index.json`]: JSON.stringify({ tags: [tag] }),
			[`app-releases/${DESK}/update-keys.json`]: list,
			[`app-releases/${DESK}/update-keys.json.sig`]: await signText(list, root),
			[`app-releases/${DESK}/${tag}/app-release.json`]: bytes,
			[`app-releases/${DESK}/${tag}/app-release.json.sig`]: await signText(bytes, next),
		});
		const github = async (list: Uint8Array): Promise<Routes> => ({
			...others,
			[feed()]: { status: 200, body: releaseList() },
			[dl('update-keys', 'update-keys.json', DESK)]: { status: 200, body: list },
			[dl('update-keys', 'update-keys.json.sig', DESK)]: { status: 200, body: await signText(list, root) },
		});
		const roots = JSON.stringify({ [DESK]: [root.pub] });
		const v1 = keyList(1, [release], [], [], DESK);
		await indexReleases(env(kv, { ADMIN_RELEASES: new MemoryBucket(await files(v1)), UPDATE_ROOT_KEYS: roots }), { fetchImpl: fakeFetch(await github(v1)), now: () => new Date(T0) });
		assert.deepEqual((await readReleases(kv as unknown as KVNamespace)).quarantined.map((q) => `${q.source}:${q.reason}`), [`admin:${DESK}:unknown_key`]);
		// The GitHub copy of the list is read first and accepted; the bucket's same list is `not_newer`
		const v2 = keyList(2, [release, next], [], [], DESK);
		const r = await indexReleases(env(kv, { ADMIN_RELEASES: new MemoryBucket(await files(v2)), UPDATE_ROOT_KEYS: roots }), { fetchImpl: fakeFetch(await github(v2)), now: () => new Date(T0 + 3600_000) });
		assert.deepEqual(r.keyLists, [{ repo: DESK, serial: 2 }]);
		assert.deepEqual(r.added, [{ source: `admin:${DESK}`, repo: DESK, tag, signed: true }]);
		assert.deepEqual((await readReleases(kv as unknown as KVNamespace)).quarantined, []);
	});

	it('a tag quarantined again for another reason keeps one record, with the new reason', async () => {
		const kv = new MemoryKV();
		const T0 = Date.parse('2026-12-09T10:50:00Z');
		const routes: Routes = { ...others, [feed()]: { status: 200, body: releaseList('v2026.12.09', 'v2026.11.30.4') }, ...(await signedRoutes('v2026.11.30.4', '2026.11.30.4', release)), ...(await signedRoutes('v2026.12.09', '2026.12.09', next)) };
		const problems: string[] = [];
		await indexReleases(env(kv), { fetchImpl: fakeFetch({ ...routes, ...(await keyRoutes(1, [release])) }), now: () => new Date(T0), onProblem: (p) => problems.push(`${p.tag}:${p.reason}`) });
		// Serial 2 adds the key the tag was signed with, and yanks its version: requeued, quarantined again as yanked
		await indexReleases(env(kv), { fetchImpl: fakeFetch({ ...routes, ...(await keyRoutes(2, [release, next], [], ['2026.12.09'])) }), now: () => new Date(T0 + 3600_000), onProblem: (p) => problems.push(`${p.tag}:${p.reason}`) });
		const q = (await readReleases(kv as unknown as KVNamespace)).quarantined.filter((x) => x.tag === 'v2026.12.09');
		assert.equal(q.length, 1, 'one record per source and tag (React keys on the Releases tab)');
		assert.equal(q[0].reason, 'yanked');
		assert.deepEqual(problems, ['v2026.12.09:unknown_key', 'v2026.12.09:yanked'], 'the new reason is reported');
	});

	it('a quarantined tag deleted from the feed is pruned on a full read, so a later releases/latest run does not count it', async () => {
		const kv = new MemoryKV();
		const T0 = Date.parse('2026-12-09T10:50:00Z');
		const at = (h: number) => () => new Date(T0 + h * 3600_000);
		const rogue = await keyPair();
		const keys = await keyRoutes(1, [release]);
		const base: Routes = { ...others, ...keys, ...(await signedRoutes('v2026.11.30.4', '2026.11.30.4', release)), ...(await signedRoutes('v2026.12.10', '2026.12.10', rogue)) };
		await indexReleases(env(kv), { fetchImpl: fakeFetch({ ...base, [feed()]: { status: 200, body: releaseList('v2026.12.10', 'v2026.11.30.4') } }), now: at(0) });
		assert.equal((await readReleases(kv as unknown as KVNamespace)).quarantined.length, 1);
		await indexReleases(env(kv), { fetchImpl: fakeFetch({ ...base, [feed()]: { status: 200, body: releaseList('v2026.11.30.4') } }), now: at(1) });
		assert.deepEqual((await readReleases(kv as unknown as KVNamespace)).quarantined, [], 'the mistag was deleted');
		await indexReleases(env(kv), { fetchImpl: fakeFetch({ ...base, [feed()]: { status: 503 }, [latest()]: { status: 302, headers: { location: 'https://github.com/Al-Ummah-Now/AlUmmahNowTools/releases/tag/v2026.11.30.4' } } }), now: at(2) });
		const tools = (await readReleasesHealth(kv as unknown as KVNamespace))?.sources[TOOLS];
		assert.deepEqual([tools?.okAt, tools?.via, tools?.reason], [at(2)().toISOString(), 'latest', 'feed_http_503'], 'read through latest (and caught up by the 10-minute tick), not quarantined');
	});

	it('a numeric beta tag keeps its verified channel after it leaves the index (yanked, or out of the history); the newest quarantined version names the reason', async () => {
		const kv = new MemoryKV();
		const keys = await keyRoutes(1, [release]);
		const routes: Routes = { ...others, [feed()]: { status: 200, body: releaseList('v2026.12.06.1', 'v2026.12.01') }, ...keys, ...(await signedRoutes('v2026.12.01', '2026.12.01', release)), ...(await signedWith('v2026.12.06.1', '2026.12.06.1', { channel: 'beta' }, release)) };
		await indexReleases(env(kv), { fetchImpl: fakeFetch(routes), now: () => new Date('2026-12-09T10:50:00Z') });
		const doc = await readReleases(kv as unknown as KVNamespace);
		assert.deepEqual(doc.seenBeta, { [`github:${TOOLS}`]: ['v2026.12.06.1'] });
		const src = `github:${TOOLS}`;
		// The beta entry gone (yanked): a stable release stuck in quarantine below the beta's version still shows
		const stuck = {
			seen: { [src]: ['v2026.12.07', 'v2026.12.06.1', 'v2026.12.05', 'v2026.12.01'] },
			entries: {},
			quarantined: [
				{ source: src, repo: TOOLS, tag: 'v2026.12.05', reason: 'bad_signature', at: '2026-12-09T10:00:00Z' },
				{ source: src, repo: TOOLS, tag: 'v2026.12.07', reason: 'unknown_key', at: '2026-12-08T10:00:00Z' },
			],
		};
		assert.deepEqual(behindReason({ ...stuck, seenBeta: { [src]: ['v2026.12.06.1'] } }, src).stable, { reason: 'quarantined', detail: 'v2026.12.07: unknown_key' }, 'highest version, not the last quarantined');
		assert.deepEqual(behindReason({ ...stuck, seen: { [src]: ['v2026.12.06.1', 'v2026.12.05', 'v2026.12.01'] }, quarantined: [stuck.quarantined[0]], seenBeta: { [src]: ['v2026.12.06.1'] } }, src).stable?.detail, 'v2026.12.05: bad_signature');
		assert.equal(behindReason({ ...stuck, seen: { [src]: ['v2026.12.06.1', 'v2026.12.05', 'v2026.12.01'] }, quarantined: [stuck.quarantined[0]] }, src).stable, undefined, 'without the verified channel it would hide');
		// Build metadata is no prerelease part: v2026.12.08+build-7 is a stable guess, so newer than the clean stable
		assert.equal(behindReason({ seen: { [src]: ['v2026.12.08+build-7', 'v2026.12.01'] }, entries: {}, quarantined: [{ source: src, repo: TOOLS, tag: 'v2026.12.08+build-7', reason: 'unknown_key', at: '' }] }, src).stable?.reason, 'quarantined');
	});

	it('unseen tags are read in version order, whatever the feed’s (update-time) order', async () => {
		const kv = new MemoryKV();
		const keys = await keyRoutes(1, [release]);
		const routes: Routes = {
			...others,
			[feed()]: { status: 200, body: releaseList('v2026.11.30.4', 'v2026.12.09', 'v2026.12.01') },
			...keys,
			...(await signedRoutes('v2026.11.30.4', '2026.11.30.4', release)),
			...(await signedRoutes('v2026.12.09', '2026.12.09', release)),
			...(await signedRoutes('v2026.12.01', '2026.12.01', release)),
		};
		const r = await indexReleases(env(kv), { fetchImpl: fakeFetch(routes), now: () => new Date('2026-12-09T10:50:00Z') });
		assert.deepEqual(r.added.map((a) => a.tag), ['v2026.12.09', 'v2026.12.01', 'v2026.11.30.4']);
	});

	it('fail closed after a key list was accepted: its file gone (404) or the root key unset stops the repo', async () => {
		const T0 = Date.parse('2026-12-09T10:50:00Z');
		const keys = await keyRoutes(1, [release]);
		const before: Routes = { ...others, [feed()]: { status: 200, body: releaseList('v2026.11.30.4') }, ...keys, ...(await signedRoutes('v2026.11.30.4', '2026.11.30.4', release)) };
		const withNew: Routes = { ...before, [feed()]: { status: 200, body: releaseList('v2026.12.09', 'v2026.11.30.4') }, ...(await signedRoutes('v2026.12.09', '2026.12.09', release)) };
		const gone: Routes = { ...withNew };
		delete gone[dl('update-keys', 'update-keys.json')];
		const cases: [string, Routes, Record<string, unknown>, string][] = [
			['404', gone, {}, 'key_list_missing'],
			['variable removed', withNew, { UPDATE_ROOT_KEYS: undefined }, 'key_list_not_accepted'],
			['emptied', withNew, { UPDATE_ROOT_KEYS: JSON.stringify({ [TOOLS]: [] }) }, 'key_list_not_accepted'],
			['malformed key', withNew, { UPDATE_ROOT_KEYS: JSON.stringify({ [TOOLS]: ['short'] }) }, 'key_list_not_accepted'],
		];
		for (const [name, routes, extra, reason] of cases) {
			const kv = new MemoryKV();
			await indexReleases(env(kv), { fetchImpl: fakeFetch(before), now: () => new Date(T0) });
			const problems: string[] = [];
			const calls: string[] = [];
			const r = await indexReleases(env(kv, extra), { fetchImpl: fakeFetch(routes, calls), now: () => new Date(T0 + 3600_000), onProblem: (p) => problems.push(p.reason) });
			assert.deepEqual(r.added, [], name);
			assert.ok(!calls.some((u) => u.includes('/v2026.12.09/')), `${name}: nothing read under the old keys`);
			assert.deepEqual(problems, [reason], name);
			assert.equal((await readReleasesHealth(kv as unknown as KVNamespace))?.sources[TOOLS]?.reason, reason, name);
		}
	});

	it('the 10-minute tick runs when the health record’s run time does not parse', async () => {
		const kv = new MemoryKV();
		kv.values.set(HEALTH_KEY, JSON.stringify({ runAt: 'not a date', sources: {} }));
		const keys = await keyRoutes(1, [release]);
		const ok: Routes = { ...others, [feed()]: { status: 200, body: releaseList() }, ...keys };
		assert.ok(await runReleaseIndexIfDue(env(kv) as never, undefined, { fetchImpl: fakeFetch(ok), now: () => new Date('2026-12-09T10:50:00Z') }));
		assert.equal((await readReleasesHealth(kv as unknown as KVNamespace))?.runAt, '2026-12-09T10:50:00.000Z');
	});

	it('every tag still in the feed stays seen: an old release edited back into the feed is read once, not every run', async () => {
		const kv = new MemoryKV();
		const keys = await keyRoutes(1, [release]);
		const src = `github:${TOOLS}`;
		await indexReleases(env(kv), { fetchImpl: fakeFetch({ ...others, [feed()]: { status: 200, body: releaseList() }, ...keys }), now: () => new Date('2026-12-09T09:50:00Z') });
		const doc = JSON.parse(kv.values.get(RELEASES_KEY)!);
		// 40 newer tags already seen (the limit), none in the feed now; a stray beta record for a tag long gone
		doc.seen[src] = Array.from({ length: 40 }, (_, i) => `v2026.12.${49 - i}`);
		doc.seenBeta = { [src]: ['v2025.1.1-gone'] };
		kv.values.set(RELEASES_KEY, JSON.stringify(doc));
		const routes: Routes = { ...others, [feed()]: { status: 200, body: releaseList('v2026.01.01') }, ...keys, ...(await signedRoutes('v2026.01.01', '2026.01.01', release)) };
		const r1 = await indexReleases(env(kv), { fetchImpl: fakeFetch(routes), now: () => new Date('2026-12-09T10:50:00Z') });
		assert.deepEqual(r1.added.map((a) => a.tag), ['v2026.01.01']);
		const after = await readReleases(kv as unknown as KVNamespace);
		assert.equal(after.seen[src].length, 40);
		assert.ok(after.seen[src].includes('v2026.01.01'), 'kept although the lowest version');
		assert.equal(after.seenBeta, undefined, 'an empty seenBeta is dropped');
		kv.ops.length = 0;
		const calls: string[] = [];
		const r2 = await indexReleases(env(kv), { fetchImpl: fakeFetch(routes, calls), now: () => new Date('2026-12-09T11:50:00Z') });
		assert.deepEqual(r2.added, []);
		assert.ok(!calls.some((u) => u.includes('/v2026.01.01/')), 'not read again');
		assert.ok(!kv.ops.includes(`put:${RELEASES_KEY}`), 'no index write');
	});

	it('a manifest up before its signature (an upload in progress) waits, hourly while newer, and is indexed once the signature is up', async () => {
		const kv = new MemoryKV();
		const T0 = Date.parse('2026-12-09T10:50:00Z');
		const at = (h: number) => () => new Date(T0 + h * 3600_000);
		const keys = await keyRoutes(1, [release]);
		const signed = await signedRoutes('v2026.12.09', '2026.12.09', release);
		const base: Routes = { ...others, [feed()]: { status: 200, body: releaseList('v2026.12.09', 'v2026.11.30.4') }, ...keys, ...(await signedRoutes('v2026.11.30.4', '2026.11.30.4', release)) };
		const half: Routes = { ...base, [dl('v2026.12.09', 'app-release.json')]: signed[dl('v2026.12.09', 'app-release.json')] };
		const problems: string[] = [];
		await indexReleases(env(kv), { fetchImpl: fakeFetch(half), now: at(0), onProblem: (p) => problems.push(`${p.tag}:${p.reason}`) });
		let doc = await readReleases(kv as unknown as KVNamespace);
		assert.deepEqual(problems, [], 'not reported: it may be seconds from done');
		assert.deepEqual(doc.quarantined, []);
		assert.equal(doc.unpublished?.[`github:${TOOLS}`]?.['v2026.12.09']?.next, new Date(at(1)().getTime() - CRON_SLACK_MS).toISOString(), 'hourly');
		assert.deepEqual(behindReason(doc, `github:${TOOLS}`).stable, { reason: 'waiting', detail: `v2026.12.09 since ${at(0)().toISOString()} (no app-release.json.sig yet)` });
		const r = await indexReleases(env(kv), { fetchImpl: fakeFetch({ ...base, ...signed }), now: at(1) });
		assert.deepEqual(r.added.map((a) => a.tag), ['v2026.12.09']);
		// A record an earlier build left (quarantined for good as missing_signature) is dropped when the tag waits
		const kv2 = new MemoryKV();
		await indexReleases(env(kv2), { fetchImpl: fakeFetch(base), now: at(0) });
		const old = JSON.parse(kv2.values.get(RELEASES_KEY)!);
		old.rev = INDEX_REV - 1;
		old.quarantined = [{ source: `github:${TOOLS}`, repo: TOOLS, tag: 'v2026.12.09', reason: 'missing_signature', at: at(0)().toISOString() }];
		kv2.values.set(RELEASES_KEY, JSON.stringify(old));
		await indexReleases(env(kv2), { fetchImpl: fakeFetch(half), now: at(1) });
		doc = await readReleases(kv2 as unknown as KVNamespace);
		assert.deepEqual(doc.quarantined, []);
		assert.ok(doc.unpublished?.[`github:${TOOLS}`]?.['v2026.12.09']);
	});

	it('Refresh now reads every quarantined tag of the source again, whatever the reason, and only that source’s', async () => {
		const kv = new MemoryKV();
		const DESK = 'AlUmmahNowDesktop';
		const T0 = Date.parse('2026-12-09T10:50:00Z');
		const list = keyList(1, [release], [], [], DESK);
		const sig = await signText(list, root);
		const desk = (tag: string, v: string, k: Key) => {
			const bytes = enc.encode(JSON.stringify(manifest(DESK, tag, v)));
			return signText(bytes, k).then((sg) => ({ [dl(tag, 'app-release.json', DESK)]: { status: 200, body: bytes }, [dl(tag, 'app-release.json.sig', DESK)]: { status: 200, body: sg } }) as Routes);
		};
		const goodSig = await desk('v0.2.1', '0.2.1', release);
		const bad: Routes = { ...goodSig, [dl('v0.2.1', 'app-release.json.sig', DESK)]: { status: 200, body: enc.encode('not json') } };
		const routes = (extra: Routes): Routes => ({
			...others,
			[feed()]: { status: 200, body: releaseList() },
			[feed(DESK)]: { status: 200, body: releaseList('v0.2.1', 'v0.2.0') },
			[dl('update-keys', 'update-keys.json', DESK)]: { status: 200, body: list },
			[dl('update-keys', 'update-keys.json.sig', DESK)]: { status: 200, body: sig },
			...extra,
		});
		const v020 = await desk('v0.2.0', '0.2.0', next);
		const bucket = new MemoryBucket({ [`app-releases/${DESK}/index.json`]: JSON.stringify({ tags: [] }), [`app-releases/${DESK}/update-keys.json`]: list, [`app-releases/${DESK}/update-keys.json.sig`]: sig });
		const e = env(kv, { ADMIN_RELEASES: bucket, UPDATE_ROOT_KEYS: JSON.stringify({ [DESK]: [root.pub] }) });
		const problems: string[] = [];
		await indexReleases(e, { fetchImpl: fakeFetch(routes({ ...bad, ...v020 })), now: () => new Date(T0), onProblem: (p) => problems.push(`${p.tag}:${p.reason}`) });
		assert.deepEqual(problems.sort(), ['v0.2.0:unknown_key', 'v0.2.1:bad_signature_file'].sort());
		// The signature file is fixed on GitHub: a normal run doesn't look, Refresh now does
		assert.deepEqual((await indexReleases(e, { fetchImpl: fakeFetch(routes({ ...goodSig, ...v020 })), now: () => new Date(T0 + 600_000) })).added, []);
		const r = await indexReleases(e, { fetchImpl: fakeFetch(routes({ ...goodSig, ...v020 })), now: () => new Date(T0 + 1200_000), recheckUnpublished: true, onProblem: (p) => problems.push(`${p.tag}:${p.reason}`) });
		assert.deepEqual(r.added.map((a) => a.tag), ['v0.2.1']);
		assert.equal(problems.length, 2, 'v0.2.0 still bad: not reported again');
		// The admin: source's Refresh now left github:'s freshly re-read tag alone
		assert.ok((await readReleases(kv as unknown as KVNamespace)).seen[`github:${DESK}`]?.includes('v0.2.0'));
	});

	it('quarantine records are capped per source: a busy source never pushes out another source’s active quarantine', async () => {
		const kv = new MemoryKV();
		const T0 = Date.parse('2026-12-09T10:50:00Z');
		const rogue = await keyPair();
		const keys = await keyRoutes(1, [release]);
		const base: Routes = { ...others, ...keys, ...(await signedRoutes('v2026.11.30.4', '2026.11.30.4', release)), ...(await signedRoutes('v2026.12.09', '2026.12.09', rogue)), ...(await signedRoutes('v2026.12.10', '2026.12.10', rogue)) };
		await indexReleases(env(kv), { fetchImpl: fakeFetch({ ...base, [feed()]: { status: 200, body: releaseList('v2026.12.09', 'v2026.11.30.4') } }), now: () => new Date(T0) });
		const doc = JSON.parse(kv.values.get(RELEASES_KEY)!);
		const busy = Array.from({ length: 25 }, (_, i) => ({ source: 'admin:AlUmmahNowDesktop', repo: 'AlUmmahNowDesktop', tag: `admin-windows-v1.0.${i}`, reason: 'bad_signature', at: new Date(T0 + 1000 + i).toISOString() })).reverse();
		doc.quarantined = [...busy, ...doc.quarantined];
		kv.values.set(RELEASES_KEY, JSON.stringify(doc));
		await indexReleases(env(kv), { fetchImpl: fakeFetch({ ...base, [feed()]: { status: 200, body: releaseList('v2026.12.10', 'v2026.12.09', 'v2026.11.30.4') } }), now: () => new Date(T0 + 3600_000) });
		const after = await readReleases(kv as unknown as KVNamespace);
		assert.deepEqual(after.quarantined.filter((q) => q.source === `github:${TOOLS}`).map((q) => q.tag), ['v2026.12.10', 'v2026.12.09']);
		const desk = after.quarantined.filter((q) => q.source === 'admin:AlUmmahNowDesktop');
		assert.equal(desk.length, 20);
		assert.ok(!desk.some((q) => ['admin-windows-v1.0.0', 'admin-windows-v1.0.4'].includes(q.tag)), 'its lowest versions go');
	});

	it('a private bucket with nothing of a repo demands no key list; with an index it fails closed on a missing key list', async () => {
		const APPLE = 'AlUmmahNowApple';
		const list = keyList(1, [release], [], [], APPLE);
		const routes: Routes = { ...others, [feed()]: { status: 200, body: releaseList() }, [dl('update-keys', 'update-keys.json', APPLE)]: { status: 200, body: list }, [dl('update-keys', 'update-keys.json.sig', APPLE)]: { status: 200, body: await signText(list, root) } };
		const roots = JSON.stringify({ [APPLE]: [root.pub] });
		const bytes = enc.encode(JSON.stringify(manifest(APPLE, 'admin-v1.0.0', '1.0.0', { artifacts: [{ app: 'admin', platform: 'macos', arch: 'arm64', kind: 'dmg', url: `r2://app-releases/${APPLE}/admin-v1.0.0/a.dmg`, sha256: 'd'.repeat(64), size: 10 }] })));
		const release1 = { [`app-releases/${APPLE}/admin-v1.0.0/app-release.json`]: bytes, [`app-releases/${APPLE}/admin-v1.0.0/app-release.json.sig`]: await signText(bytes, release) };
		const cases: [string, Record<string, string | Uint8Array>, string[]][] = [
			['no index', {}, []],
			// The GitHub copy of the list is accepted first in the run: the bucket's is then missing, each run
			['an index, no key list', { [`app-releases/${APPLE}/index.json`]: JSON.stringify({ tags: ['admin-v1.0.0'] }), ...release1 }, [`admin:${APPLE}:key_list_missing`, `admin:${APPLE}:key_list_missing`]],
		];
		for (const [name, files, expected] of cases) {
			const kv = new MemoryKV();
			const problems: string[] = [];
			const gets: string[] = [];
			for (let i = 0; i < 2; i++) {
				const bucket = new MemoryBucket({ ...files });
				const r = await indexReleases(env(kv, { ADMIN_RELEASES: bucket, UPDATE_ROOT_KEYS: roots }), { fetchImpl: fakeFetch(routes), now: () => new Date(Date.parse('2026-12-09T10:50:00Z') + i * 3600_000), onProblem: (p) => problems.push(`${p.source}:${p.reason}`) });
				assert.deepEqual(r.added, [], name);
				gets.push(...bucket.gets);
			}
			assert.deepEqual(problems, expected, name);
			const apple = gets.filter((k) => k.startsWith(`app-releases/${APPLE}/`));
			assert.ok(!apple.some((k) => k.includes('admin-v1.0.0')), `${name}: no release of the bucket read under no list`);
			if (name === 'no index') assert.deepEqual(apple, [`app-releases/${APPLE}/index.json`, `app-releases/${APPLE}/index.json`], 'only the index: no key list asked for');
			else assert.ok(apple.includes(`app-releases/${APPLE}/update-keys.json`));
		}
	});

	it('an R2 error on the admin bucket skips that source only: GitHub is indexed and the health record written', async () => {
		const kv = new MemoryKV();
		const keys = await keyRoutes(1, [release]);
		const ok: Routes = { ...others, [feed()]: { status: 200, body: releaseList('v2026.12.09') }, ...keys, ...(await signedRoutes('v2026.12.09', '2026.12.09', release)) };
		const bucket = new MemoryBucket({}, (key) => key.endsWith('/index.json'));
		const r = await indexReleases(env(kv, { ADMIN_RELEASES: bucket }), { fetchImpl: fakeFetch(ok), now: () => new Date('2026-12-09T10:50:00Z') });
		assert.deepEqual(r.added.map((a) => a.tag), ['v2026.12.09']);
		assert.ok(bucket.gets.some((k) => k.endsWith('/index.json')), 'the bucket was asked');
		assert.equal((await readReleases(kv as unknown as KVNamespace)).entries[entryKey('tools', 'windows', 'stable')]?.version, '2026.12.09');
		const health = await readReleasesHealth(kv as unknown as KVNamespace);
		assert.equal(health?.runAt, '2026-12-09T10:50:00.000Z');
		assert.deepEqual(health?.sources[TOOLS], { okAt: '2026-12-09T10:50:00.000Z', via: 'feed' });
	});

	it('a staff build in the admin bucket without its signature is quarantined and reported (no upload race there); Refresh now reads it once fixed', async () => {
		const kv = new MemoryKV();
		const DESK = 'AlUmmahNowDesktop';
		const tag = 'admin-windows-v1.6.0';
		const bytes = enc.encode(JSON.stringify(manifest(DESK, tag, '1.6.0', { artifacts: [{ app: 'admin', platform: 'windows', arch: 'x64', kind: 'msix', url: `r2://app-releases/${DESK}/${tag}/a.msix`, sha256: 'c'.repeat(64), size: 10 }] })));
		const list = keyList(1, [release], [], [], DESK);
		const files: Record<string, Uint8Array | string> = {
			[`app-releases/${DESK}/index.json`]: JSON.stringify({ tags: [tag] }),
			[`app-releases/${DESK}/update-keys.json`]: list,
			[`app-releases/${DESK}/update-keys.json.sig`]: await signText(list, root),
			[`app-releases/${DESK}/${tag}/app-release.json`]: bytes,
		};
		const e = (b: MemoryBucket) => env(kv, { ADMIN_RELEASES: b, UPDATE_ROOT_KEYS: JSON.stringify({ [DESK]: [root.pub] }) });
		const problems: string[] = [];
		await indexReleases(e(new MemoryBucket(files)), { fetchImpl: fakeFetch({}), now: () => new Date('2026-12-09T10:50:00Z'), onProblem: (p) => problems.push(`${p.source}:${p.tag}:${p.reason}`) });
		assert.ok(problems.includes(`admin:${DESK}:${tag}:missing_signature`));
		const doc = await readReleases(kv as unknown as KVNamespace);
		assert.deepEqual(doc.quarantined.map((q) => `${q.source}:${q.reason}`), [`admin:${DESK}:missing_signature`]);
		assert.equal(doc.unpublished?.[`admin:${DESK}`], undefined, 'not waiting out of sight');
		const fixed = new MemoryBucket({ ...files, [`app-releases/${DESK}/${tag}/app-release.json.sig`]: await signText(bytes, release) });
		const r = await indexReleases(e(fixed), { fetchImpl: fakeFetch({}), now: () => new Date('2026-12-09T11:00:00Z'), recheckUnpublished: true });
		assert.deepEqual(r.added.map((a) => a.tag), [tag]);
	});

	it('a numeric beta tag waiting for its signature holds up the beta channel only, and is looked at hourly', async () => {
		const kv = new MemoryKV();
		const T0 = Date.parse('2026-12-09T10:50:00Z');
		const at = (h: number) => () => new Date(T0 + h * 3600_000);
		const keys = await keyRoutes(1, [release]);
		const beta = await signedWith('v2026.12.10.1', '2026.12.10.1', { channel: 'beta' }, release);
		const routes: Routes = {
			...others,
			[feed()]: { status: 200, body: releaseList('v2026.12.10.1', 'v2026.11.30.4') },
			...keys,
			...(await signedRoutes('v2026.11.30.4', '2026.11.30.4', release)),
			[dl('v2026.12.10.1', 'app-release.json')]: beta[dl('v2026.12.10.1', 'app-release.json')],
		};
		for (let h = 0; h <= 6; h++) await indexReleases(env(kv), { fetchImpl: fakeFetch(routes), now: at(h) });
		const doc = await readReleases(kv as unknown as KVNamespace);
		const w = doc.unpublished?.[`github:${TOOLS}`]?.['v2026.12.10.1'];
		assert.deepEqual([w?.channel, w?.missing, w?.checks], ['beta', 'app-release.json.sig', 7], 'hourly: looked at every run');
		const behind = behindReason(doc, `github:${TOOLS}`);
		assert.equal(behind.stable, undefined);
		assert.equal(behind.beta?.reason, 'waiting');
		const health = await readReleasesHealth(kv as unknown as KVNamespace);
		assert.equal(indexStaleness(health, at(6)(), [TOOLS], 'stable').stale, false, 'stable clients still told the truth');
		assert.equal(indexStaleness(health, at(6)(), [TOOLS], 'beta').stale, true);
	});

	it('Refresh now before a waiting tag’s time updates what it waits for (a release whose manifest is now up), keeping its schedule', async () => {
		const kv = new MemoryKV();
		const T0 = Date.parse('2026-12-09T10:50:00Z');
		const keys = await keyRoutes(1, [release]);
		const base: Routes = { ...others, [feed()]: { status: 200, body: releaseList('v2026.12.10.1', 'v2026.11.30.4') }, ...keys, ...(await signedRoutes('v2026.11.30.4', '2026.11.30.4', release)) };
		await indexReleases(env(kv), { fetchImpl: fakeFetch(base), now: () => new Date(T0) });
		const before = (await readReleases(kv as unknown as KVNamespace)).unpublished?.[`github:${TOOLS}`]?.['v2026.12.10.1'];
		assert.ok(before && !before.missing && !before.channel, 'the release files are missing');
		const beta = await signedWith('v2026.12.10.1', '2026.12.10.1', { channel: 'beta' }, release);
		await indexReleases(env(kv), { fetchImpl: fakeFetch({ ...base, [dl('v2026.12.10.1', 'app-release.json')]: beta[dl('v2026.12.10.1', 'app-release.json')] }), now: () => new Date(T0 + 600_000), recheckUnpublished: true });
		const after = (await readReleases(kv as unknown as KVNamespace)).unpublished?.[`github:${TOOLS}`]?.['v2026.12.10.1'];
		assert.deepEqual(after, { since: before.since, next: before.next, checks: before.checks, missing: 'app-release.json.sig', channel: 'beta' });
	});

	it('Refresh now on a repo failing closed (no key list accepted) touches nothing: no requeue, no index write', async () => {
		const kv = new MemoryKV();
		const doc = emptyReleases();
		doc.rev = INDEX_REV;
		doc.rooted = [TOOLS];
		doc.seen[`github:${TOOLS}`] = ['v2026.12.09'];
		doc.quarantined = [{ source: `github:${TOOLS}`, repo: TOOLS, tag: 'v2026.12.09', reason: 'bad_signature', at: '2026-12-09T09:00:00.000Z' }];
		kv.values.set(RELEASES_KEY, JSON.stringify(doc));
		kv.ops.length = 0;
		await indexReleases(env(kv), { fetchImpl: fakeFetch({ ...others, [feed()]: { status: 200, body: releaseList('v2026.12.09') } }), now: () => new Date('2026-12-09T10:50:00Z'), recheckUnpublished: true });
		assert.ok(!kv.ops.includes(`put:${RELEASES_KEY}`));
		assert.deepEqual((await readReleases(kv as unknown as KVNamespace)).seen[`github:${TOOLS}`], ['v2026.12.09']);
	});

	it('Refresh now: a waiting tag whose channel changes to one it is newer for goes back to hourly, so it is indexed within the hour', async () => {
		const kv = new MemoryKV();
		const T0 = Date.parse('2026-12-09T10:50:00Z');
		const keys = await keyRoutes(1, [release]);
		const tag = 'v2026.12.10.1';
		const asBeta = await signedWith(tag, '2026.12.10.1', { channel: 'beta' }, release);
		const asStable = await signedRoutes(tag, '2026.12.10.1', release);
		const base: Routes = {
			...others,
			[feed()]: { status: 200, body: releaseList('v2026.12.20.1', tag, 'v2026.12.08') },
			...keys,
			...(await signedWith('v2026.12.20.1', '2026.12.20.1', { channel: 'beta' }, release)),
			...(await signedRoutes('v2026.12.08', '2026.12.08', release)),
		};
		// Uploaded as a beta, older than the clean beta: not new, so it backs off (made a day here)
		await indexReleases(env(kv), { fetchImpl: fakeFetch({ ...base, [dl(tag, 'app-release.json')]: asBeta[dl(tag, 'app-release.json')] }), now: () => new Date(T0) });
		const doc = JSON.parse(kv.values.get(RELEASES_KEY)!);
		const w = doc.unpublished[`github:${TOOLS}`][tag];
		assert.equal(w.channel, 'beta');
		w.next = new Date(T0 + 20 * 3600_000).toISOString();
		w.checks = 5;
		kv.values.set(RELEASES_KEY, JSON.stringify(doc));
		// Re-uploaded as stable (newer than the clean stable), still without its signature: Refresh now
		const at = T0 + 600_000;
		await indexReleases(env(kv), { fetchImpl: fakeFetch({ ...base, [dl(tag, 'app-release.json')]: asStable[dl(tag, 'app-release.json')] }), now: () => new Date(at), recheckUnpublished: true });
		const after = (await readReleases(kv as unknown as KVNamespace)).unpublished?.[`github:${TOOLS}`]?.[tag];
		assert.deepEqual(after, { since: w.since, next: new Date(at + 3600_000 - CRON_SLACK_MS).toISOString(), checks: 5, missing: 'app-release.json.sig', channel: 'stable' });
		// The signature arrives: the next hourly run indexes it
		const r = await indexReleases(env(kv), { fetchImpl: fakeFetch({ ...base, ...asStable }), now: () => new Date(at + 3600_000 - CRON_SLACK_MS) });
		assert.deepEqual(r.added.map((a) => a.tag), [tag]);
		// A wait already hourly is left as it was
		const kv2 = new MemoryKV();
		await indexReleases(env(kv2), { fetchImpl: fakeFetch({ ...base, [dl(tag, 'app-release.json')]: asStable[dl(tag, 'app-release.json')] }), now: () => new Date(T0) });
		const first = (await readReleases(kv2 as unknown as KVNamespace)).unpublished?.[`github:${TOOLS}`]?.[tag];
		await indexReleases(env(kv2), { fetchImpl: fakeFetch({ ...base, [dl(tag, 'app-release.json')]: asStable[dl(tag, 'app-release.json')] }), now: () => new Date(T0 + 600_000), recheckUnpublished: true });
		assert.equal((await readReleases(kv2 as unknown as KVNamespace)).unpublished?.[`github:${TOOLS}`]?.[tag]?.next, first?.next);
	});
});

describe('release notes for a tag when GitHub is down', () => {
	const keyed = async () => {
		const kv = new MemoryKV();
		const doc = { ...emptyReleases(), keys: { [TOOLS]: { serial: 1, list: '{}', sig: '', revoked: [], yanked: [], acceptedAt: new Date(0).toISOString() } } };
		await kv.put(RELEASES_KEY, JSON.stringify(doc));
		return kv as unknown as KVNamespace;
	};
	const realFetch = globalThis.fetch;
	const stub = (impl: typeof fetch) => { globalThis.fetch = impl; };
	const restore = () => { globalThis.fetch = realFetch; };

	it('answers a retryable error, not a raw one, when the release download is a GitHub 521', async () => {
		stub((async () => new Response('', { status: 521 })) as typeof fetch);
		try {
			await assert.rejects(readReleaseNotesForTag(await keyed(), TOOLS, 'v2026.12.18'), (e: unknown) => e instanceof ReleaseNotesUnavailableError && /521/.test((e as Error).message));
		} finally {
			restore();
		}
	});

	it('answers a retryable error when GitHub rate limits or the connection fails', async () => {
		try {
			stub((async () => new Response('', { status: 429 })) as typeof fetch);
			await assert.rejects(readReleaseNotesForTag(await keyed(), TOOLS, 'v2026.12.18'), ReleaseNotesUnavailableError);
			stub((async () => { throw new TypeError('network connection lost'); }) as typeof fetch);
			await assert.rejects(readReleaseNotesForTag(await keyed(), TOOLS, 'v2026.12.18'), ReleaseNotesUnavailableError);
		} finally {
			restore();
		}
	});

	it('still answers null for a tag GitHub says has no manifest, and never asks GitHub for a repo with no keys', async () => {
		const calls: string[] = [];
		stub((async (input: RequestInfo | URL) => { calls.push(String(input)); return new Response('', { status: 404 }); }) as typeof fetch);
		try {
			assert.equal(await readReleaseNotesForTag(await keyed(), TOOLS, 'v2026.12.18'), null);
			calls.length = 0;
			assert.equal(await readReleaseNotesForTag(new MemoryKV() as unknown as KVNamespace, TOOLS, 'v2026.12.18'), null);
			assert.deepEqual(calls, []);
		} finally {
			restore();
		}
	});
});
