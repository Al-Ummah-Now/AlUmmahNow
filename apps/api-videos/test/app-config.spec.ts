/** Epic 9.3: /api/v1/app-config minimum-version check. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from './helpers';
import { AppConfigGet } from '../src/endpoints/app-config/appConfigGet';
import { INDEX_REV, indexReleases } from '../src/lib/app-updates/releases';
import { writeFeatureSwitch } from '@al-ummah/shared-types';
import { compareVersions, loadVersionsDocument, policyFor, updateStatus } from '../src/lib/app-config';
import { forgetFeatureSwitches } from '../src/lib/features/switches';
import { SqliteD1 } from './search-sqlite-d1';

class MemoryKV {
	constructor(private values: Record<string, unknown>) {}
	async get(key: string) {
		return this.values[key] ?? null;
	}
}

/** A search D1 with the appUpdates switch on (AUN-APP-UPDATES; it defaults off) */
async function switchedOn(): Promise<D1Database> {
	const d1 = new SqliteD1() as unknown as D1Database;
	await writeFeatureSwitch({ SEARCH_DB: d1 } as never, { key: 'appUpdates', enabled: true, expectedVersion: 0, actorId: 'usr_admin1', currentStored: false });
	forgetFeatureSwitches();
	return d1;
}

function app() {
	return buildApp((r) => r.get('/api/app-config', AppConfigGet));
}
async function call(query: string, env: Record<string, unknown> = {}) {
	return app().fetch(new Request(`http://x/api/app-config?${query}`), env as never);
}

describe('compareVersions / updateStatus', () => {
	it('compares numerically; a pre-release is below its release (AUN-APP-UPDATES §2.1)', () => {
		assert.equal(compareVersions('1.10.0', '1.9.9'), 1);
		assert.equal(compareVersions('1.2.3', '1.2.3'), 0);
		assert.equal(compareVersions('0.9.0', '1.0.0'), -1);
		assert.equal(compareVersions('1.2.0-beta.1', '1.2.0'), -1);
		assert.equal(compareVersions('1.2.0+build.1', '1.2.0'), 0);
		assert.throws(() => compareVersions('1.2', '1.0.0'));
	});
	it('required below the minimum, recommended below the latest', () => {
		const p = { minimumVersion: '1.2.0', latestVersion: '1.5.0' };
		assert.equal(updateStatus('1.1.9', p), 'required');
		assert.equal(updateStatus('1.2.0', p), 'recommended');
		assert.equal(updateStatus('1.5.0', p), 'ok');
		assert.equal(updateStatus('2.0.0', { minimumVersion: '1.0.0' }), 'ok');
	});
	it('falls back from app/platform to app/* to the default', () => {
		const doc = { 'viewer/ios': { minimumVersion: '2.0.0' }, 'viewer/*': { minimumVersion: '1.0.0' } };
		assert.equal(policyFor(doc, 'viewer', 'ios').minimumVersion, '2.0.0');
		assert.equal(policyFor(doc, 'viewer', 'android').minimumVersion, '1.0.0');
		assert.equal(policyFor(doc, 'studio', 'ios').minimumVersion, '0.0.0');
	});
});

describe('GET /api/app-config', () => {
	it('no root key: notice with no URL; a root key in the variable ends it at once (AUN-APP-UPDATES §4.1.1)', async () => {
		const tag = 'v2026.11.24';
		const url = `https://github.com/Al-Ummah-Now/AlUmmahNowTools/releases/tag/${tag}`;
		const entry = { app: 'tools', platform: 'windows', channel: 'stable', repo: 'AlUmmahNowTools', version: '2026.11.24', tag, publishedAt: '2026-11-24T20:29:30Z', notes: { en: 'Unsigned.', ar: 'غير موقَّع.' }, signed: false, private: false, url, manifestUrl: url, artifacts: [], stores: [], history: [] };
		const APP_CONFIG = new MemoryKV({ releases: { entries: { 'tools/windows/stable': entry }, keys: {}, seen: {} } });
		const SEARCH_DB = await switchedOn();
		const ask = async (extra: Record<string, unknown> = {}) =>
			((await (await call('platform=windows&app=tools&version=2026.11.22&source=managed', { APP_CONFIG, SEARCH_DB, ...extra })).json()) as { update: Record<string, unknown> }).update;
		const u = await ask();
		assert.deepEqual([u.enabled, u.status, u.action, u.latestVersion, u.signed, u.available, u.notes], [true, 'recommended', 'notice', '2026.11.24', false, true, null]);
		assert.deepEqual([u.url, u.storeUrl, u.manifestUrl, u.tag, u.keys], [null, null, null, null, null]);
		for (const UPDATE_ROOT_KEYS of [JSON.stringify({ AlUmmahNowTools: ['WDF0ms+fkqEYaNE9+4ouJJUzdja9NV+sZkoitP8P2kg='] }), 'not json']) {
			const closed = await ask({ UPDATE_ROOT_KEYS });
			assert.deepEqual([closed.status, closed.action, closed.latestVersion], ['ok', 'none', null], UPDATE_ROOT_KEYS);
		}
	});

	it('stale index: a downloaded build that would hear "up to date" gets 503 release_index_stale; an offer still goes out', async () => {
		const now = Date.now();
		const iso = (hoursAgo: number) => new Date(now - hoursAgo * 3600_000).toISOString();
		const tag = 'v2026.11.30.4';
		const url = `https://github.com/Al-Ummah-Now/AlUmmahNowTools/releases/tag/${tag}`;
		const entry = {
			app: 'tools', platform: 'windows', channel: 'stable', repo: 'AlUmmahNowTools', version: '2026.11.30.4', tag, publishedAt: '2026-11-30T15:29:30Z',
			notes: { en: 'Notes.', ar: 'ملاحظات.' }, signed: true, private: false, url, manifestUrl: `${url}/app-release.json`,
			artifacts: [{ app: 'tools', platform: 'windows', arch: 'x64', kind: 'velopack-full', url: `${url}/x.nupkg`, sha256: 'a'.repeat(64), size: 1 }], stores: [], history: [],
		};
		const releases = { entries: { 'tools/windows/stable': entry }, keys: { AlUmmahNowTools: { serial: 1, list: '{}', sig: '{}', revoked: [], yanked: [], acceptedAt: iso(300) } }, seen: {}, rooted: ['AlUmmahNowTools'] };
		const staleHealth = { runAt: iso(0), sources: { AlUmmahNowTools: { okAt: iso(7), failedAt: iso(0), reason: 'rate_limited', failingSince: iso(6.5) } } };
		const SEARCH_DB = await switchedOn();
		const UPDATE_ROOT_KEYS = JSON.stringify({ AlUmmahNowTools: ['WDF0ms+fkqEYaNE9+4ouJJUzdja9NV+sZkoitP8P2kg='] });
		const ask = (query: string, health: unknown) => call(query, { APP_CONFIG: new MemoryKV({ releases, 'releases:health': health }), SEARCH_DB, UPDATE_ROOT_KEYS });
		const q = (version: string, source = 'direct') => `app=tools&platform=windows&version=${version}&source=${source}&arch=x64&channel=stable`;

		// The production report: Tools 2026.11.30.4, asking while the index is stale
		const refused = await ask(q('2026.11.30.4'), staleHealth);
		assert.equal(refused.status, 503);
		assert.equal(refused.headers.get('Retry-After'), '600');
		assert.equal(refused.headers.get('Cache-Control'), 'no-store');
		const body: any = await refused.json();
		assert.deepEqual([body.code, body.error], ['service_unavailable', 'release_index_stale']);
		assert.equal((await ask(q('2026.11.30.4', 'managed'), staleHealth)).status, 503);
		// Every reason a newer release isn't in the index, not only GitHub reads: a key list not accepted or refused,
		// a newer release quarantined, a newer tag waiting for its files
		for (const [reason, detail] of [['key_list_not_accepted'], ['key_list_bad_signature'], ['quarantined', 'v2026.12.09: unknown_key'], ['waiting', `v2026.12.09 since ${iso(6.5)}`]]) {
			const health = { runAt: iso(0), sources: { AlUmmahNowTools: { okAt: iso(7), failedAt: iso(0), reason, ...(detail ? { detail } : {}), failingSince: iso(6.5) } } };
			const res = await ask(q('2026.11.30.4'), health);
			assert.equal(res.status, 503, reason);
			assert.equal(((await res.json()) as { error: string }).error, 'release_index_stale');
		}

		// An offer is still made, marked stale
		const offered: any = await (await ask(q('2026.11.30.3'), staleHealth)).json();
		assert.deepEqual([offered.update.status, offered.update.action, offered.update.latestVersion, offered.update.stale], ['recommended', 'install', '2026.11.30.4', true]);
		// Not a downloaded build: answered as before, marked stale
		const store: any = await (await ask(q('2026.11.30.4', 'msstore'), staleHealth)).json();
		assert.deepEqual([store.update.status, store.update.stale], ['ok', true]);
		// Fresh, or no health record yet: "up to date" is the truth
		for (const health of [{ runAt: iso(0), sources: { AlUmmahNowTools: { okAt: iso(1), via: 'feed' } } }, null]) {
			const res = await ask(q('2026.11.30.4'), health);
			assert.equal(res.status, 200);
			const u: any = (await res.json()).update;
			assert.deepEqual([u.status, u.stale], ['ok', false]);
		}
		// Another repo's trouble doesn't touch Tools
		const desktopStale = { runAt: iso(0), sources: { AlUmmahNowTools: { okAt: iso(0) }, AlUmmahNowDesktop: { okAt: iso(9), failedAt: iso(0), reason: 'feed_http_503' } } };
		assert.equal((await ask(q('2026.11.30.4'), desktopStale)).status, 200);
		forgetFeatureSwitches();
	});

	it('Apple: after a run over releases without files, a Mac build is told the truth, and the App Store version comes from the lookup', async () => {
		const APPLE = 'AlUmmahNowApple';
		const now = Date.now();
		const iso = (hoursAgo: number) => new Date(now - hoursAgo * 3600_000).toISOString();
		const values = new Map<string, string>();
		const APP_CONFIG = {
			get: async (key: string, opts?: { type?: string }) => (values.has(key) ? (opts?.type === 'json' ? JSON.parse(values.get(key)!) : values.get(key)) : null),
			put: async (key: string, value: string) => void values.set(key, value),
			delete: async (key: string) => void values.delete(key),
		} as unknown as KVNamespace;
		const live = { version: '0.1.28', trackId: 1, url: 'https://apps.apple.com/app/id1', checkedAt: iso(1) };
		values.set('releases', JSON.stringify({
			updatedAt: iso(1), entries: {}, keys: {}, rooted: [], quarantined: [], rev: INDEX_REV, seen: { [`github:${APPLE}`]: ['v0.1.8'] },
			appStore: { 'net.alummahnow.viewer.mac': live, 'net.alummahnow.viewer': live },
			unpublished: { [`github:${APPLE}`]: { 'v0.1.28': { since: iso(9), next: iso(-9), checks: 9 } } },
		}));
		values.set('releases:health', JSON.stringify({ runAt: iso(1), sources: { [APPLE]: { okAt: iso(10), failedAt: iso(1), reason: 'waiting', detail: `v0.1.28 since ${iso(9)}`, failingSince: iso(9) } } }));
		const SEARCH_DB = await switchedOn();
		const ask = (platform: string, version: string, source: string, name = 'viewer') => call(`app=${name}&platform=${platform}&version=${version}&source=${source}&channel=stable`, { APP_CONFIG, SEARCH_DB });

		assert.equal((await ask('macos', '0.1.8', 'direct', 'studio')).status, 503, 'the false alarm: a downloaded Studio could not be answered');

		const list = JSON.stringify(['v0.1.28', 'v0.1.8'].map((tag_name) => ({ tag_name, draft: false, prerelease: false })));
		const fetchImpl = (async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.startsWith('https://api.github.com/')) return new Response(url.includes(APPLE) ? list : '[]');
			return new Response('', { status: 404 });
		}) as typeof fetch;
		await indexReleases({ APP_CONFIG }, { fetchImpl });

		const direct = await ask('macos', '0.1.8', 'direct', 'studio');
		assert.equal(direct.status, 200);
		const d: any = (await direct.json()).update;
		assert.deepEqual([d.status, d.action, d.latestVersion, d.url, d.stale], ['ok', 'none', null, null, false]);
		for (const platform of ['macos', 'ios', 'ipados']) {
			const behind: any = (await (await ask(platform, '0.1.25', 'appstore')).json()).update;
			assert.deepEqual([behind.status, behind.action, behind.latestVersion, behind.storeUrl, behind.stale], ['recommended', 'store', '0.1.28', live.url, false], platform);
			const current: any = (await (await ask(platform, '0.1.28', 'appstore')).json()).update;
			assert.deepEqual([current.status, current.stale], ['ok', false], platform);
		}
		forgetFeatureSwitches();
	});

	it('stale index: only the build’s own repo and channel; expected, not an error; the web, admin apps, App Store and a build below its minimum are answered', async () => {
		const now = Date.now();
		const iso = (hoursAgo: number) => new Date(now - hoursAgo * 3600_000).toISOString();
		const tag = 'v2026.11.30.4';
		const url = `https://github.com/Al-Ummah-Now/AlUmmahNowTools/releases/tag/${tag}`;
		const entry = {
			app: 'tools', platform: 'windows', channel: 'stable', repo: 'AlUmmahNowTools', version: '2026.11.30.4', tag, publishedAt: '2026-11-30T15:29:30Z',
			notes: { en: 'Notes.', ar: 'ملاحظات.' }, signed: true, private: false, url, manifestUrl: `${url}/app-release.json`,
			artifacts: [{ app: 'tools', platform: 'windows', arch: 'x64', kind: 'velopack-full', url: `${url}/x.nupkg`, sha256: 'a'.repeat(64), size: 1 }], stores: [], history: [],
		};
		const releases = { entries: { 'tools/windows/stable': entry }, keys: { AlUmmahNowTools: { serial: 1, list: '{}', sig: '{}', revoked: [], yanked: [], acceptedAt: iso(300) } }, seen: {}, rooted: ['AlUmmahNowTools'] };
		const failing = { okAt: iso(7), failedAt: iso(0), reason: 'rate_limited', failingSince: iso(6.5) };
		const allStale = { runAt: iso(0), sources: Object.fromEntries(['AlUmmahNowDesktop', 'AlUmmahNowTools', 'AlUmmahNowApple', 'AlUmmahNowAndroid'].map((r) => [r, failing])) };
		const SEARCH_DB = await switchedOn();
		const UPDATE_ROOT_KEYS = JSON.stringify({ AlUmmahNowTools: ['WDF0ms+fkqEYaNE9+4ouJJUzdja9NV+sZkoitP8P2kg='] });
		const ask = (query: string, health: unknown, extra: Record<string, unknown> = {}) => call(query, { APP_CONFIG: new MemoryKV({ releases, 'releases:health': health, ...extra }), SEARCH_DB, UPDATE_ROOT_KEYS });
		const tools = (version: string, more = '') => `app=tools&platform=windows&version=${version}&source=direct&arch=x64${more}`;

		// Expected: the logging middleware and error reporting leave it alone (the stale index has its one Errors item)
		const refused = await ask(tools('2026.11.30.4', '&channel=stable'), allStale);
		assert.equal(refused.status, 503);
		assert.equal(refused.headers.get('X-Error-Expected'), 'release_index_stale');
		// No GitHub repo behind the answer: never stale
		const web: any = await (await ask('app=viewer&platform=web&version=1.0.0', allStale)).json();
		assert.equal(web.update.stale, false);
		// The admin apps come from the private bucket: a GitHub limit says nothing about them
		const admin = await ask('app=admin&platform=windows&version=0.1.0&source=direct', allStale);
		assert.equal(admin.status, 200);
		assert.equal(((await admin.json()) as any).update.stale, false);
		// A store build is answered as before, marked stale
		const store: any = await (await ask('app=viewer&platform=ios&version=1.0.0&source=appstore', allStale)).json();
		assert.deepEqual([store.update.status, store.update.stale], ['ok', true]);
		// Below the minimum: the answer still goes out (required), marked stale
		const below = await ask(tools('2026.11.30.4'), allStale, { versions: { 'tools/windows': { minimumVersion: '2026.12.01' } } });
		assert.equal(below.status, 200);
		const b: any = await below.json();
		assert.deepEqual([b.update.status, b.update.stale], ['required', true]);
		// Only the beta channel behind: beta builds can't be told "up to date"; stable ones can
		const betaOnly = { runAt: iso(0), sources: { AlUmmahNowTools: { okAt: iso(0), via: 'latest', failedAt: iso(0), reason: 'feed_http_503', failingSince: iso(7), beta: { okAt: iso(7), failedAt: iso(0), reason: 'feed_http_503', failingSince: iso(6.9) } } } };
		assert.equal((await ask(tools('2026.11.30.4', '&channel=beta'), betaOnly)).status, 503);
		const stable = await ask(tools('2026.11.30.4', '&channel=stable'), betaOnly);
		assert.equal(stable.status, 200);
		assert.equal(((await stable.json()) as any).update.stale, false);
		assert.equal((await ask(tools('2026.11.30.4'), betaOnly)).status, 200, 'no channel: stable');
		forgetFeatureSwitches();
	});

	it('never blocks without configuration, and shows nothing while the switch is off', async () => {
		const res = await call('platform=android&app=viewer&version=0.1.0');
		assert.equal(res.status, 200);
		const body: any = await res.json();
		assert.deepEqual(body.api, { current: '1', supported: ['1'] });
		assert.equal(body.update.enabled, false);
		assert.equal(body.update.status, 'ok');
		assert.equal(body.update.minimumVersion, '0.0.0');
		assert.equal(body.update.action, 'none');
		assert.equal(res.headers.get('Cache-Control'), 'public, max-age=300');
	});

	it('switch off: a build below the minimum is not held (AUN-APP-UPDATES)', async () => {
		forgetFeatureSwitches();
		const kv = new MemoryKV({ versions: { 'viewer/ios': { minimumVersion: '1.3.0', latestVersion: '1.4.0' } } });
		const body: any = await (await call('platform=ios&app=viewer&version=1.2.9', { APP_CONFIG: kv })).json();
		assert.equal(body.update.status, 'ok');
		assert.equal(body.update.enabled, false);
	});

	it('switch on: requires an update below the configured minimum', async () => {
		const kv = new MemoryKV({ versions: { 'viewer/ios': { minimumVersion: '1.3.0', latestVersion: '1.4.0', storeUrl: 'https://apps.apple.com/app/id1', message: { en: 'Sign-in changed.', ar: 'تغيّر تسجيل الدخول.' } } } });
		const body: any = await (await call('platform=ios&app=viewer&version=1.2.9', { APP_CONFIG: kv, SEARCH_DB: await switchedOn() })).json();
		assert.equal(body.update.enabled, true);
		assert.equal(body.update.status, 'required');
		assert.equal(body.update.storeUrl, 'https://apps.apple.com/app/id1');
		assert.deepEqual(body.update.message, { en: 'Sign-in changed.', ar: 'تغيّر تسجيل الدخول.' });
		forgetFeatureSwitches();
	});

	it('a beta policy overrides the platform policy for beta builds', () => {
		const doc = { 'viewer/ios': { minimumVersion: '1.0.0' }, 'viewer/ios#beta': { minimumVersion: '1.5.0' } };
		assert.equal(policyFor(doc, 'viewer', 'ios', 'beta').minimumVersion, '1.5.0');
		assert.equal(policyFor(doc, 'viewer', 'ios', 'stable').minimumVersion, '1.0.0');
	});

	it('accepts 4-part versions, channel, source, arch and kind; refuses unknown ones', async () => {
		assert.equal((await call('platform=windows&app=tools&version=2026.11.22.2&channel=stable&source=direct&arch=x64&kind=zip')).status, 200);
		assert.equal((await call('platform=ios&app=viewer&version=1.2.3.2&source=testflight&channel=beta')).status, 200);
		assert.equal((await call('platform=ios&app=viewer&version=1.2.3&source=sideload')).status, 400);
		assert.equal((await call('platform=windows&app=tools&version=2026.11.22&source=direct&kind=unknown')).status, 400);
	});

	it('gates MSI/ZIP/TAR direct installs on explicit kind query param over HTTP', async () => {
		const iso = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3600_000).toISOString();
		const tag = 'v2026.12.11';
		const url = `https://github.com/Al-Ummah-Now/AlUmmahNowTools/releases/tag/${tag}`;
		const manifestUrl = `https://github.com/Al-Ummah-Now/AlUmmahNowTools/releases/download/${tag}/app-release.json`;
		const msiOnly = {
			entries: {
				'tools/windows/stable': {
					app: 'tools', platform: 'windows', channel: 'stable', repo: 'AlUmmahNowTools',
					version: '2026.12.11', tag, publishedAt: iso(1),
					notes: { en: 'Fixes.', ar: 'إصلاحات.' }, signed: true, private: false, url, manifestUrl,
					artifacts: [{ app: 'tools', platform: 'windows', arch: 'x64', kind: 'msi', url: `https://github.com/Al-Ummah-Now/AlUmmahNowTools/releases/download/${tag}/tools.msi`, sha256: 'a'.repeat(64), size: 1000 }],
					stores: [], history: [],
				},
				'tools/linux/stable': {
					app: 'tools', platform: 'linux', channel: 'stable', repo: 'AlUmmahNowTools',
					version: '2026.12.11', tag, publishedAt: iso(1),
					notes: { en: 'Fixes.', ar: 'إصلاحات.' }, signed: true, private: false, url, manifestUrl,
					artifacts: [{ app: 'tools', platform: 'linux', arch: 'x64', kind: 'tar', url: `https://github.com/Al-Ummah-Now/AlUmmahNowTools/releases/download/${tag}/tools.tar.gz`, sha256: 'b'.repeat(64), size: 1000 }],
					stores: [], history: [],
				},
			},
			keys: { AlUmmahNowTools: { serial: 1, list: '{}', sig: '{}', revoked: [], yanked: [], acceptedAt: iso(2) } },
			seen: {},
			rooted: ['AlUmmahNowTools'],
		};
		const health = { runAt: iso(0), sources: { AlUmmahNowTools: { okAt: iso(0), via: 'latest' } } };
		const env = { APP_CONFIG: new MemoryKV({ releases: msiOnly, 'releases:health': health }), SEARCH_DB: await switchedOn(), UPDATE_ROOT_KEYS: JSON.stringify({ AlUmmahNowTools: ['WDF0ms+fkqEYaNE9+4ouJJUzdja9NV+sZkoitP8P2kg='] }) };
		const legacy: any = await (await call('app=tools&platform=windows&version=2026.12.10&source=direct&arch=x64', env)).json();
		const msi: any = await (await call('app=tools&platform=windows&version=2026.12.10&source=direct&arch=x64&kind=msi', env)).json();
		const zip: any = await (await call('app=tools&platform=windows&version=2026.12.10&source=direct&arch=x64&kind=zip', env)).json();
		const linuxLegacy: any = await (await call('app=tools&platform=linux&version=2026.12.10&source=direct&arch=x64', env)).json();
		const linuxTar: any = await (await call('app=tools&platform=linux&version=2026.12.10&source=direct&arch=x64&kind=tar', env)).json();
		assert.equal(legacy.update.action, 'download');
		assert.equal(legacy.update.manifestUrl, null);
		assert.equal(msi.update.action, 'install');
		assert.equal(msi.update.manifestUrl, manifestUrl);
		assert.equal(zip.update.action, 'download');
		assert.equal(zip.update.manifestUrl, null);
		assert.equal(linuxLegacy.update.action, 'download');
		assert.equal(linuxLegacy.update.manifestUrl, null);
		assert.equal(linuxTar.update.action, 'install');
		assert.equal(linuxTar.update.manifestUrl, manifestUrl);
		forgetFeatureSwitches();
	});

	it('ignores entries of apps we no longer have', async () => {
		const kv = new MemoryKV({ versions: { 'kids/ios': { minimumVersion: '9.0.0' }, 'kids/*': { minimumVersion: '9.0.0' }, 'viewer/ios': { minimumVersion: '1.3.0' } } });
		const body: any = await (await call('platform=ios&app=viewer&version=1.2.9', { APP_CONFIG: kv, SEARCH_DB: await switchedOn() })).json();
		assert.equal(body.update.status, 'required');
		assert.equal((await call('platform=ios&app=kids&version=1.0.0', { APP_CONFIG: kv })).status, 400);
		forgetFeatureSwitches();
	});

	it('ignores an invalid versions document', async () => {
		const kv = new MemoryKV({ versions: { 'viewer/ios': { minimumVersion: 'nine', storeUrl: 'javascript:alert(1)' } } });
		assert.equal((await loadVersionsDocument(kv as never)).doc, undefined);
		const body: any = await (await call('platform=ios&app=viewer&version=1.0.0', { APP_CONFIG: kv })).json();
		assert.equal(body.update.status, 'ok');
	});

	it('rejects unknown platforms, apps and malformed versions', async () => {
		for (const q of ['platform=symbian&app=viewer&version=1.0.0', 'platform=ios&app=other&version=1.0.0', 'platform=ios&app=viewer&version=1.0', 'platform=ios&app=viewer']) {
			assert.equal((await call(q)).status, 400, q);
		}
	});
});
