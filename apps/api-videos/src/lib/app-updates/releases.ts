/**
 * The release index (wiki AUN-APP-UPDATES §3.2, §3.5, §3.6): which app version is out, per app,
 * platform and channel, built from the signed `app-release.json` each app repo publishes.
 *
 * Runs on the hourly cron and on the admin's Refresh now. Sources:
 * - each public repo's GitHub releases: the public Atom feed lists tags (no REST API quota, so it
 *   never competes with the shared GitHub token); manifests are release assets;
 * - staff-only admin releases: the private release bucket (ADMIN_RELEASES, read-only), never public.
 *
 * Fail closed. A repo whose root-signed key list (`update-keys.json`) has been seen is "keys set
 * up", for good: from then on every manifest must carry a valid signature under its current,
 * non-revoked keys, or it is quarantined (never indexed, never linked) and flags the admin Errors
 * page.
 *
 * Before a repo has a root key (wiki §5.5), its published unsigned releases feed a notice only: a version, never a
 * file, a link or the release's own notes. A tag whose release is a draft (or that never got a release) has no files
 * yet and is looked at again: after an hour, then less and less often, at least daily, while it is in the feed.
 *
 * GitHub rate limits (HTTP 429) end the run's GitHub reads at once; the next run tries again, and only a
 * limit that lasts for hours is a warning.
 *
 * Every read is anonymous and tokenless: the Atom feed, then (when the feed can't be read) the
 * `releases/latest` redirect, which names the newest published release; manifests and key lists are release
 * downloads. The REST API (api.github.com, 60 requests an hour per shared egress IP) is only asked for the
 * optional prerelease flag, and a refusal there never stops a run.
 *
 * Each run writes a small health record (`releases:health`): when each GitHub repo was last read in full and
 * why it wasn't. "In full" also means nothing newer is missing: a refused key list, or a tag newer than every
 * tag read cleanly that was quarantined or is still waiting for its files, counts as not read. The
 * index is stale when a repo hasn't been read in full for STALE_AFTER_MS; the admin Releases tab and Errors
 * page say so and why, and update checks that would otherwise hear "nothing newer" are told the server can't
 * confirm it (appConfigGet.ts).
 */
import {
	APP_RELEASE_MANIFEST_MAX_BYTES,
	APP_RELEASE_REPOS,
	AppReleaseManifestSchema,
	appReleaseTrustFrom,
	compareAppVersions,
	parseAppReleaseTag,
	verifyAppReleaseManifest,
	verifyAppUpdateKeyList,
	type AppConfigApp,
	type AppConfigPlatform,
	type AppReleaseArtifact,
	type AppReleaseManifest,
	type AppReleaseNotes,
	type AppReleaseRepo,
	type AppUpdateChannel,
} from '@al-ummah/shared-types';
import { logger } from '../logger';

export const RELEASES_KEY = 'releases';
const RUNNING_KEY = 'releases:running';
/** The index's health record (ReleasesHealth): written once a run, apart from the index so it stays small */
export const HEALTH_KEY = 'releases:health';
/** A GitHub repo not read in full for this long makes the index stale (six hourly runs in a row) */
export const STALE_AFTER_MS = 6 * 3600_000;
/** Tags remembered per source, so a tag is fetched once */
const SEEN_PER_SOURCE = 40;
/** Newest feed entries looked at per run */
const FEED_ENTRIES = 15;
const HISTORY = 5;
const QUARANTINE_KEPT = 20;
const FETCH_TIMEOUT_MS = 10_000;
const KEY_LIST_MAX_BYTES = 16 * 1024;
const SIG_MAX_BYTES = 4096;
const SUMS_MAX_BYTES = 64 * 1024;
const FEED_MAX_BYTES = 2 * 1024 * 1024;
const LOOKUP_MAX_BYTES = 256 * 1024;
/** A rate limit from GitHub this long in a row is a warning (one run's 429 is routine on shared egress) */
const RATE_LIMIT_WARN_AFTER_MS = 6 * 3600_000;
/** A tag with no release files yet is looked at again after 1 h, doubling to at most a day */
const UNPUBLISHED_FIRST_WAIT_MS = 3600_000;
const UNPUBLISHED_MAX_WAIT_MS = 24 * 3600_000;
/**
 * The hourly cron does not fire on the exact millisecond: waits and thresholds are shortened by this
 * so "after an hour" is the next run, not the one after (as APP_STORE_EVERY_MS does).
 */
const CRON_SLACK_MS = 5 * 60_000;
/**
 * Bump to look at every tag again: the next run clears `seen` and reads every tag in each feed again (accepted key
 * lists, entries and quarantine records stay; a release already quarantined for the same reason isn't reported
 * again). 3: re-index tags so existing entries capture GitHub prerelease metadata. 4: an index that marked newer
 * releases seen without indexing them (an older build, or state carried over) catches up.
 */
export const INDEX_REV = 4;
/**
 * At most this many GitHub tags are read a run (a rebuild after INDEX_REV, or a long outage); the rest wait for
 * the 10-minute catch-up. A tag is up to five subrequests (manifest and signature, each through GitHub's redirect
 * to its file host, and the prerelease flag), so a run stays near 100 for tags plus 4 a repo for the feed and key
 * list: well inside the hourly invocation's subrequest limit, which other hourly jobs share.
 */
export const TAG_READS_PER_RUN = 20;
/** Repos whose staff-only admin builds are published to the private bucket */
export const ADMIN_RELEASE_REPOS: readonly AppReleaseRepo[] = ['AlUmmahNowDesktop', 'AlUmmahNowApple'];

/** Production App Store apps whose live version Apple's public lookup reports (wiki §3.3). */
export const APP_STORE_BUNDLES: readonly { app: AppConfigApp; platforms: readonly AppConfigPlatform[]; bundleId: string; mac?: boolean }[] = [
	{ app: 'viewer', platforms: ['ios', 'ipados'], bundleId: 'net.alummahnow.viewer' },
	{ app: 'viewer', platforms: ['macos'], bundleId: 'net.alummahnow.viewer.mac', mac: true },
	{ app: 'studio', platforms: ['ios', 'ipados'], bundleId: 'net.alummahnow.studio' },
];

/** The App Store is asked once a day. */
export const APP_STORE_EVERY_MS = 24 * 3600_000 - 10 * 60_000;

export interface ReleaseHistoryItem {
	version: string;
	tag: string;
	publishedAt: string;
	signed: boolean;
}

export interface ReleaseEntry {
	app: AppConfigApp;
	platform: AppConfigPlatform;
	channel: AppUpdateChannel;
	repo: AppReleaseRepo;
	version: string;
	tag: string;
	publishedAt: string;
	notes: AppReleaseNotes;
	/** Verified under the repo's keys; false only while the repo has no keys yet */
	signed: boolean;
	/** GitHub release prerelease flag (when recorded by manifest or indexer) */
	prerelease?: boolean;
	/** From the private admin bucket: no public links */
	private: boolean;
	/** The release page (null for private releases) */
	url: string | null;
	manifestUrl: string | null;
	/** This pair's files */
	artifacts: AppReleaseArtifact[];
	/** Uploaded to a store by this tag (TestFlight, Play, Microsoft Store) */
	stores: string[];
	history: ReleaseHistoryItem[];
}

export interface AppStoreStatus {
	version: string;
	trackId: number;
	url: string;
	checkedAt: string;
}

/** A repo's accepted key list (wiki §3.5): the exact text and signature, served to apps as is. */
export interface RepoKeys {
	serial: number;
	list: string;
	sig: string;
	/** Every key id ever revoked and version ever yanked (key lists and signed manifests) */
	revoked: string[];
	yanked: string[];
	acceptedAt: string;
}

export interface QuarantinedRelease {
	source: string;
	repo: AppReleaseRepo;
	tag: string;
	reason: string;
	at: string;
}

export interface ReleasesDocument {
	updatedAt: string;
	/** `<app>/<platform>/<channel>` */
	entries: Record<string, ReleaseEntry>;
	/** bundle id → what users can install from the App Store now */
	appStore: Record<string, AppStoreStatus>;
	/** When the App Store was last asked (at most daily) */
	appStoreAskedAt?: string;
	/** Tags already looked at, newest first, per source (`github:<repo>`, `admin:<repo>`) */
	seen: Record<string, string[]>;
	/** Repos a root key was ever configured for: they never go back to the unsigned notice */
	rooted: AppReleaseRepo[];
	rev?: number;
	/** Present once a repo's key list was accepted: the repo is then "keys set up" for good */
	keys: Partial<Record<AppReleaseRepo, RepoKeys>>;
	/** Newest first */
	quarantined: QuarantinedRelease[];
	/**
	 * Tags in a feed with neither a manifest nor checksums (a draft, a release still being published,
	 * or a git tag that never got a release), per source: when they are looked at next.
	 */
	unpublished?: Record<string, Record<string, { since: string; next: string; checks: number }>>;
	/** Since when GitHub has answered the index with a rate limit, run after run (cleared by a good read) */
	githubLimitedSince?: string;
}

/** One GitHub repo's last reads (ReleasesHealth.sources, keyed by repo) */
export interface SourceHealth {
	/** The last run that read its tags and every tag due, with nothing left for later and no newer release missing */
	okAt?: string;
	/**
	 * The last run that couldn't, and why: `rate_limited`, `feed_http_<status>`, `feed_unreadable`,
	 * `manifest_unreadable`, `key_list_unreadable`, `key_list_not_accepted`, `key_list_<problem>` (a newer key list
	 * refused), `quarantined` (a tag newer than every tag read cleanly was quarantined), `waiting` (a newer tag
	 * has no release files yet) or `deferred` (more tags than one run reads, TAG_READS_PER_RUN)
	 */
	failedAt?: string;
	reason?: string;
	/** Which tag and why, for `quarantined` (`<tag>: <reason>`) and `waiting` (`<tag> since <time>`) */
	detail?: string;
	/** The first failed run since the last good one (cleared by a good run) */
	failingSince?: string;
	/** Where the last good run found its tags: the Atom feed, or the `releases/latest` redirect */
	via?: 'feed' | 'latest';
}

export interface ReleasesHealth {
	/** The last run that finished */
	runAt: string;
	sources: Partial<Record<AppReleaseRepo, SourceHealth>>;
	/** Set while the stale item is open on the admin Errors page, so it is resolved once */
	staleReportedAt?: string;
}

export interface Staleness {
	stale: boolean;
	/** Repos not read in full for STALE_AFTER_MS, oldest first */
	repos: { repo: AppReleaseRepo; since: string | null; reason: string | null; detail: string | null }[];
	/** The oldest full read among the stale repos (null: never read in full) */
	lastOkAt: string | null;
}

export interface ReleasesEnv {
	APP_CONFIG?: KVNamespace;
	/** JSON `{ "<repo>": ["<base64 raw ed25519 root public key>"] }` (wiki §9 K-R); not secret */
	UPDATE_ROOT_KEYS?: string;
	/** The private admin release bucket, read-only (wiki §3.6) */
	ADMIN_RELEASES?: R2Bucket;
}

export interface IndexProblem {
	source: string;
	repo: AppReleaseRepo;
	tag: string;
	reason: string;
	detail?: string;
}

export interface IndexResult {
	added: { source: string; repo: AppReleaseRepo; tag: string; signed: boolean }[];
	problems: IndexProblem[];
	feedErrors: { source: string; status: number | string }[];
	keyLists: { repo: AppReleaseRepo; serial: number }[];
	appStoreChecked: number;
	/** GitHub sources this run left for the next one after GitHub answered with a rate limit */
	rateLimited: string[];
	/** The health record this run wrote */
	health?: ReleasesHealth;
	skipped?: 'running' | 'no_kv';
}

export const entryKey = (app: string, platform: string, channel: string) => `${app}/${platform}/${channel}`;

export function emptyReleases(): ReleasesDocument {
	return { updatedAt: new Date(0).toISOString(), entries: {}, appStore: {}, seen: {}, keys: {}, rooted: [], quarantined: [] };
}

/** Never throws: a bad variable trusts no root key (no repo can then leave "no keys yet"). */
export function rootKeys(raw: string | undefined): Partial<Record<AppReleaseRepo, string[]>> {
	if (!raw) return {};
	try {
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		const out: Partial<Record<AppReleaseRepo, string[]>> = {};
		for (const repo of APP_RELEASE_REPOS) {
			const keys = parsed[repo];
			if (Array.isArray(keys)) out[repo] = keys.filter((k): k is string => typeof k === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(k)).slice(0, 2);
		}
		return out;
	} catch {
		logger.warn('[AppUpdates] UPDATE_ROOT_KEYS is not valid JSON; no root key trusted');
		return {};
	}
}

/**
 * Repos with no root key at all: their releases may feed the unsigned notice (wiki §5.5). Fails closed:
 * a variable that isn't a JSON object or names an unknown repo, or a repo with any value but an empty list, counts as
 * configured.
 */
export function noKeyRepos(doc: Pick<ReleasesDocument, 'keys' | 'rooted'>, raw: string | undefined): Set<AppReleaseRepo> {
	let configured: Record<string, unknown> = {};
	if (raw) {
		try {
			const parsed: unknown = JSON.parse(raw);
			if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return new Set();
			configured = parsed as Record<string, unknown>;
			// A name that is no repo of ours is probably a typo of one that has a key
			if (Object.keys(configured).some((k) => !(APP_RELEASE_REPOS as readonly string[]).includes(k))) return new Set();
		} catch {
			return new Set();
		}
	}
	return new Set(
		APP_RELEASE_REPOS.filter((repo) => {
			const v = configured[repo];
			const none = v === undefined || (Array.isArray(v) && v.length === 0);
			return none && !doc.keys[repo] && !doc.rooted.includes(repo);
		}),
	);
}

/** Tags in a GitHub releases Atom feed, newest first. The fixed `update-keys` release is not a tag of an app. */
export function tagsFromAtom(xml: string, repo: AppReleaseRepo): string[] {
	const out: string[] = [];
	const re = new RegExp(`https://github\\.com/Al-Ummah-Now/${repo}/releases/tag/([^"<>\\s]+)`, 'g');
	for (const m of xml.matchAll(re)) {
		const tag = decodeURIComponent(m[1]);
		if (parseAppReleaseTag(tag) && !out.includes(tag)) out.push(tag);
		if (out.length >= FEED_ENTRIES) break;
	}
	return out;
}

async function fetchWithTimeout(fetchImpl: typeof fetch, url: string, redirect: 'follow' | 'manual' = 'follow'): Promise<Response> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
	try {
		return await fetchImpl(url, { signal: controller.signal, headers: { 'User-Agent': 'AlUmmahNow-release-index', Accept: '*/*' }, redirect });
	} finally {
		clearTimeout(timer);
	}
}

/** One place a repo's releases come from. `null`: not there (404). Throws on anything else, so the tag is retried. */
interface Source {
	id: string;
	repo: AppReleaseRepo;
	private: boolean;
	tags(): Promise<string[]>;
	/** The newest published release's tag, without the feed (null: none, or not a tag of an app) */
	latestTag?(): Promise<string | null>;
	file(tag: string, name: string, max: number): Promise<Uint8Array | null | 'too_large'>;
	keyFile(name: string, max: number): Promise<Uint8Array | null | 'too_large'>;
	isPrerelease?(tag: string): Promise<boolean | undefined>;
}

/** The tag a `releases/latest` redirect names (`Location: …/releases/tag/<tag>`), or null. */
export function tagFromLatestRedirect(location: string | null, repo: AppReleaseRepo): string | null {
	if (!location) return null;
	let path: string;
	try {
		const url = new URL(location, 'https://github.com/');
		if (url.hostname !== 'github.com') return null;
		path = url.pathname;
	} catch {
		return null;
	}
	const prefix = `/Al-Ummah-Now/${repo}/releases/tag/`;
	if (!path.startsWith(prefix)) return null;
	let tag: string;
	try {
		tag = decodeURIComponent(path.slice(prefix.length));
	} catch {
		return null;
	}
	return parseAppReleaseTag(tag) ? tag : null;
}

/** Reads at most `max` bytes: a bigger file is never held in memory. */
async function body(res: Response, max: number): Promise<Uint8Array | 'too_large'> {
	const reader = res.body?.getReader();
	if (!reader) return new Uint8Array();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > max) {
			await reader.cancel();
			return 'too_large';
		}
		chunks.push(value);
	}
	const out = new Uint8Array(size);
	let at = 0;
	for (const c of chunks) {
		out.set(c, at);
		at += c.byteLength;
	}
	return out;
}

/**
 * GitHub refused for now (HTTP 429, or 403 with no requests left). The release downloads and the feed
 * are anonymous, from Cloudflare's shared egress, so this happens now and then; the run stops asking
 * GitHub at once rather than piling on, and the next run tries again.
 */
export class GithubRateLimitedError extends Error {
	constructor(readonly status: number) {
		super(`GitHub rate limit (HTTP ${status})`);
		this.name = 'GithubRateLimitedError';
	}
}

function rateLimited(res: Response): boolean {
	return res.status === 429 || (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0');
}

/** The REST API's state within one run: once it refuses (403/429), it isn't asked again until the next run. */
interface ApiState {
	refused: boolean;
}

function githubSource(fetchImpl: typeof fetch, repo: AppReleaseRepo, api: ApiState = { refused: false }): Source {
	const get = async (url: string, max: number) => {
		const res = await fetchWithTimeout(fetchImpl, url);
		if (res.status === 404) return null;
		if (rateLimited(res)) throw new GithubRateLimitedError(res.status);
		if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
		return body(res, max);
	};
	return {
		id: `github:${repo}`,
		repo,
		private: false,
		async tags() {
			const res = await fetchWithTimeout(fetchImpl, `https://github.com/Al-Ummah-Now/${repo}/releases.atom`);
			if (rateLimited(res)) throw new GithubRateLimitedError(res.status);
			if (!res.ok) throw Object.assign(new Error(`feed HTTP ${res.status}`), { status: res.status });
			const xml = await body(res, FEED_MAX_BYTES);
			if (xml === 'too_large') throw Object.assign(new Error('feed too large'), { status: 'too_large' });
			return tagsFromAtom(decode(xml), repo);
		},
		async latestTag() {
			// The redirect alone: its Location names the tag, and no page body is read
			const res = await fetchWithTimeout(fetchImpl, `https://github.com/Al-Ummah-Now/${repo}/releases/latest`, 'manual');
			if (rateLimited(res)) throw new GithubRateLimitedError(res.status);
			if (res.status === 404) return null;
			if (res.status < 300 || res.status >= 400) throw Object.assign(new Error(`latest HTTP ${res.status}`), { status: res.status });
			return tagFromLatestRedirect(res.headers.get('location'), repo);
		},
		file: (tag, name, max) => get(`https://github.com/Al-Ummah-Now/${repo}/releases/download/${encodeURIComponent(tag)}/${name}`, max),
		keyFile: (name, max) => get(`https://github.com/Al-Ummah-Now/${repo}/releases/download/update-keys/${name}`, max),
		async isPrerelease(tag) {
			// Optional metadata: the anonymous REST quota is shared by every Worker on the egress IP
			if (api.refused) return undefined;
			try {
				const res = await fetchWithTimeout(fetchImpl, `https://api.github.com/repos/Al-Ummah-Now/${repo}/releases/tags/${encodeURIComponent(tag)}`);
				if (res.status === 403 || res.status === 429) api.refused = true;
				if (!res.ok) return undefined;
				const data = (await res.json().catch(() => null)) as { prerelease?: unknown } | null;
				return typeof data?.prerelease === 'boolean' ? data.prerelease : undefined;
			} catch {
				return undefined;
			}
		},
	};
}

function bucketSource(bucket: R2Bucket, repo: AppReleaseRepo): Source {
	const get = async (key: string, max: number) => {
		const obj = await bucket.get(key);
		if (!obj) return null;
		if (obj.size > max) return 'too_large' as const;
		return new Uint8Array(await obj.arrayBuffer());
	};
	return {
		id: `admin:${repo}`,
		repo,
		private: true,
		async tags() {
			const raw = await get(`app-releases/${repo}/index.json`, 64 * 1024);
			if (!raw || raw === 'too_large') return [];
			const parsed = JSON.parse(new TextDecoder().decode(raw)) as { tags?: unknown };
			return Array.isArray(parsed.tags) ? parsed.tags.filter((t): t is string => typeof t === 'string' && parseAppReleaseTag(t) !== null).slice(0, FEED_ENTRIES) : [];
		},
		file: (tag, name, max) => get(`app-releases/${repo}/${tag}/${name}`, max),
		keyFile: (name, max) => get(`app-releases/${repo}/${name}`, max),
	};
}

const decode = (b: Uint8Array) => new TextDecoder().decode(b);

type ManifestOutcome = { kind: 'missing' } | { kind: 'ok'; manifest: AppReleaseManifest; signed: boolean } | { kind: 'quarantined'; reason: string; detail?: string };

/** Fetch and check one tag's manifest under the repo's state (keys set up or not). */
export async function loadManifest(source: Source, tag: string, keys: RepoKeys | undefined): Promise<ManifestOutcome> {
	const bytes = await source.file(tag, 'app-release.json', APP_RELEASE_MANIFEST_MAX_BYTES);
	if (bytes === null) return { kind: 'missing' };
	if (bytes === 'too_large') return { kind: 'quarantined', reason: 'too_large' };
	const sig = await source.file(tag, 'app-release.json.sig', SIG_MAX_BYTES);
	if (keys) {
		if (sig === null) return { kind: 'quarantined', reason: 'missing_signature' };
		if (sig === 'too_large') return { kind: 'quarantined', reason: 'bad_signature_file' };
		const list = JSON.parse(keys.list) as Parameters<typeof appReleaseTrustFrom>[0];
		const trust = appReleaseTrustFrom(list, { revoked: keys.revoked, yanked: keys.yanked });
		const verified = await verifyAppReleaseManifest(bytes, decode(sig), trust, { repo: source.repo, tag });
		if (verified.ok === true) return { kind: 'ok', manifest: verified.manifest, signed: true };
		const failure = verified as Extract<typeof verified, { ok: false }>;
		return { kind: 'quarantined', reason: failure.reason, detail: failure.detail };
	}
	// No keys yet: the schema alone, for the admin page only (never offered to downloaded builds)
	let json: unknown;
	try {
		json = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes));
	} catch {
		return { kind: 'quarantined', reason: 'bad_json' };
	}
	const parsed = AppReleaseManifestSchema.safeParse(json);
	if (!parsed.success) return { kind: 'quarantined', reason: 'bad_manifest', detail: parsed.error.issues.slice(0, 3).map((i) => `${i.path.map(String).join('.')}: ${i.message}`).join('; ') };
	if (parsed.data.repo !== source.repo) return { kind: 'quarantined', reason: 'wrong_repo' };
	if (parsed.data.tag !== tag) return { kind: 'quarantined', reason: 'wrong_tag' };
	return { kind: 'ok', manifest: parsed.data, signed: false };
}

/** A newer root-signed key list, if there is one. Throws on a fetch failure (retried next run). */
export async function loadKeyList(source: Source, roots: readonly string[], current: RepoKeys | undefined, now: Date): Promise<{ accepted?: RepoKeys; problem?: string }> {
	if (!roots.length) return {};
	const list = await source.keyFile('update-keys.json', KEY_LIST_MAX_BYTES);
	if (list === null) return {};
	if (list === 'too_large') return { problem: 'too_large' };
	const sig = await source.keyFile('update-keys.json.sig', SIG_MAX_BYTES);
	if (sig === null || sig === 'too_large') return { problem: 'bad_signature_file' };
	const verified = await verifyAppUpdateKeyList(list, decode(sig), roots, { repo: source.repo, storedSerial: current?.serial });
	if (verified.ok === false) {
		const reason = (verified as Extract<typeof verified, { ok: false }>).reason;
		// The same list again is the normal case, not a problem
		return reason === 'not_newer' ? {} : { problem: reason };
	}
	const accepted = (verified as Extract<typeof verified, { ok: true }>).list;
	const trust = appReleaseTrustFrom(accepted, { revoked: current?.revoked, yanked: current?.yanked });
	return { accepted: { serial: accepted.serial, list: decode(list), sig: decode(sig), revoked: trust.revoked, yanked: trust.yanked, acceptedAt: now.toISOString() } };
}

/** Removes a repo's unsigned releases: its root key is configured now. */
function dropUnsigned(doc: ReleasesDocument, repo: AppReleaseRepo): boolean {
	let changed = false;
	for (const [key, e] of Object.entries(doc.entries)) {
		if (e.repo === repo && !e.signed) {
			delete doc.entries[key];
			changed = true;
		}
	}
	return changed;
}

/** Pairs a manifest releases: every (app, platform) with a file or a store upload. */
function pairsOf(m: AppReleaseManifest): { app: AppConfigApp; platform: AppConfigPlatform }[] {
	const seen = new Map<string, { app: AppConfigApp; platform: AppConfigPlatform }>();
	for (const x of [...m.artifacts, ...m.stores]) seen.set(`${x.app}/${x.platform}`, { app: x.app, platform: x.platform });
	return [...seen.values()];
}

/** Folds one release into the document; a pair keeps its newest version. Returns whether anything changed. */
export function applyManifest(doc: ReleasesDocument, m: AppReleaseManifest, signed: boolean, isPrivate = false, githubPrerelease?: boolean): boolean {
	let changed = false;
	const prerelease = typeof githubPrerelease === 'boolean' ? githubPrerelease : typeof m.prerelease === 'boolean' ? m.prerelease : undefined;
	const url = isPrivate ? null : `https://github.com/Al-Ummah-Now/${m.repo}/releases/tag/${m.tag}`;
	const manifestUrl = isPrivate ? null : `https://github.com/Al-Ummah-Now/${m.repo}/releases/download/${m.tag}/app-release.json`;
	for (const { app, platform } of pairsOf(m)) {
		const key = entryKey(app, platform, m.channel);
		const current = doc.entries[key];
		const item: ReleaseHistoryItem = { version: m.version, tag: m.tag, publishedAt: m.publishedAt, signed };
		if (current && current.history.some((h) => h.tag === m.tag)) continue;
		if (current && compareAppVersions(m.version, current.version) <= 0) {
			current.history = [...current.history, item].sort((a, b) => compareAppVersions(b.version, a.version)).slice(0, HISTORY);
			changed = true;
			continue;
		}
		doc.entries[key] = {
			app,
			platform,
			channel: m.channel,
			repo: m.repo,
			version: m.version,
			tag: m.tag,
			publishedAt: m.publishedAt,
			notes: m.notes,
			signed,
			...(prerelease !== undefined ? { prerelease } : {}),
			private: isPrivate,
			url,
			manifestUrl,
			artifacts: m.artifacts.filter((a) => a.app === app && a.platform === platform),
			stores: m.stores.filter((s) => s.app === app && s.platform === platform).map((s) => s.source),
			history: [item, ...(current?.history ?? [])].slice(0, HISTORY),
		};
		changed = true;
	}
	return changed;
}

/** Drops every entry whose latest version its repo has yanked (no notice until a newer release). */
export function dropYanked(doc: ReleasesDocument): boolean {
	let changed = false;
	for (const [key, e] of Object.entries(doc.entries)) {
		const yanked = doc.keys[e.repo]?.yanked ?? [];
		if (yanked.some((v) => compareAppVersions(v, e.version) === 0)) {
			delete doc.entries[key];
			changed = true;
		}
	}
	return changed;
}

/** Apple's public lookup: the version users can install now. Null when the app is not on the store. */
export async function lookupAppStore(fetchImpl: typeof fetch, bundleId: string, mac: boolean): Promise<Omit<AppStoreStatus, 'checkedAt'> | null> {
	const url = `https://itunes.apple.com/lookup?bundleId=${encodeURIComponent(bundleId)}${mac ? '&entity=macSoftware' : ''}`;
	const res = await fetchWithTimeout(fetchImpl, url);
	if (!res.ok) throw new Error(`App Store lookup ${bundleId}: HTTP ${res.status}`);
	const raw = await body(res, LOOKUP_MAX_BYTES);
	if (raw === 'too_large') throw new Error(`App Store lookup ${bundleId}: too large`);
	const json = JSON.parse(decode(raw)) as { results?: { version?: unknown; trackId?: unknown; trackViewUrl?: unknown; bundleId?: unknown }[] };
	const hit = json.results?.find((r) => r.bundleId === bundleId);
	if (!hit || typeof hit.version !== 'string' || typeof hit.trackId !== 'number') return null;
	const trackUrl = typeof hit.trackViewUrl === 'string' && hit.trackViewUrl.startsWith('https://apps.apple.com/') ? hit.trackViewUrl : `https://apps.apple.com/app/id${hit.trackId}`;
	return { version: hit.version, trackId: hit.trackId, url: trackUrl };
}

export async function readReleases(kv: KVNamespace | undefined): Promise<ReleasesDocument> {
	if (!kv) return emptyReleases();
	const raw = (await kv.get(RELEASES_KEY, { type: 'json' })) as Partial<ReleasesDocument> | null;
	if (!raw || typeof raw !== 'object') return emptyReleases();
	return {
		updatedAt: raw.updatedAt ?? new Date(0).toISOString(),
		entries: raw.entries ?? {},
		appStore: raw.appStore ?? {},
		...(raw.appStoreAskedAt ? { appStoreAskedAt: raw.appStoreAskedAt } : {}),
		seen: raw.seen ?? {},
		keys: raw.keys ?? {},
		rooted: raw.rooted ?? [],
		rev: raw.rev,
		quarantined: raw.quarantined ?? [],
		...(raw.unpublished && typeof raw.unpublished === 'object' && !Array.isArray(raw.unpublished) ? { unpublished: raw.unpublished } : {}),
		...(typeof raw.githubLimitedSince === 'string' && raw.githubLimitedSince ? { githubLimitedSince: raw.githubLimitedSince } : {}),
	};
}

/** The health record, or null before the first run that wrote one. Never throws. */
export async function readReleasesHealth(kv: KVNamespace | undefined, cacheTtl?: number): Promise<ReleasesHealth | null> {
	if (!kv) return null;
	try {
		const raw = (await kv.get(HEALTH_KEY, cacheTtl ? { type: 'json', cacheTtl } : { type: 'json' })) as Partial<ReleasesHealth> | null;
		if (!raw || typeof raw !== 'object' || typeof raw.runAt !== 'string') return null;
		const sources = raw.sources && typeof raw.sources === 'object' && !Array.isArray(raw.sources) ? raw.sources : {};
		return { runAt: raw.runAt, sources, ...(typeof raw.staleReportedAt === 'string' ? { staleReportedAt: raw.staleReportedAt } : {}) };
	} catch {
		return null;
	}
}

/** Folds one run's outcomes into the health record and saves it. Never throws (the index is already saved). */
async function writeHealth(kv: KVNamespace, outcomes: Map<AppReleaseRepo, Outcome>, now: Date): Promise<ReleasesHealth | undefined> {
	try {
		const health = (await readReleasesHealth(kv)) ?? { runAt: now.toISOString(), sources: {} };
		const at = now.toISOString();
		health.runAt = at;
		for (const [repo, o] of outcomes) {
			const before = health.sources[repo] ?? {};
			if (o.reason) {
				const { detail: _old, ...rest } = before;
				health.sources[repo] = { ...rest, failedAt: at, reason: o.reason, ...(o.detail ? { detail: o.detail } : {}), failingSince: before.failingSince ?? at };
			} else {
				health.sources[repo] = { okAt: at, ...(o.via ? { via: o.via } : {}) };
			}
		}
		await kv.put(HEALTH_KEY, JSON.stringify(health));
		return health;
	} catch (error) {
		logger.warn('[AppUpdates] Release index health not saved', { error: error instanceof Error ? error.message : String(error) });
		return undefined;
	}
}

/** Remembers (or forgets) that the stale item is open on the Errors page, so it is resolved once. */
export async function markStaleReported(kv: KVNamespace, health: ReleasesHealth, at: string | null): Promise<void> {
	const next: ReleasesHealth = { ...health };
	if (at) next.staleReportedAt = at;
	else delete next.staleReportedAt;
	await kv.put(HEALTH_KEY, JSON.stringify(next));
}

/**
 * Which GitHub repos the index hasn't read in full for STALE_AFTER_MS. No health record yet (a new
 * environment, or the first run after this shipped) is not stale: nothing is known to be missing.
 * `only`: just these repos (the repo an update check is about).
 */
export function indexStaleness(health: ReleasesHealth | null, now: Date, only?: readonly AppReleaseRepo[]): Staleness {
	if (!health) return { stale: false, repos: [], lastOkAt: null };
	const repos: Staleness['repos'] = [];
	for (const repo of only ?? APP_RELEASE_REPOS) {
		const s = health.sources[repo];
		// A repo the runs never looked at (no record) isn't one they failed to read
		if (!s) continue;
		// The last good read, or (never read in full) the first failure: stale once it is that old. An hourly
		// cron that stops running makes the index stale too, with no failure recorded.
		const from = Date.parse(s.okAt ?? s.failingSince ?? '');
		if (!Number.isFinite(from) || now.getTime() - from < STALE_AFTER_MS) continue;
		const notRun = Boolean(s.okAt && !s.failedAt);
		repos.push({ repo, since: s.okAt ?? null, reason: notRun ? 'not_run' : (s.reason ?? null), detail: notRun ? null : (s.detail ?? null) });
	}
	repos.sort((a, b) => (a.since ?? '').localeCompare(b.since ?? ''));
	return { stale: repos.length > 0, repos, lastOkAt: repos.length ? repos[0].since : null };
}

/** One GitHub repo's outcome in a run (health record): read in full, or why not */
type Outcome = { reason?: string; detail?: string; via?: SourceHealth['via'] };

/**
 * Why a source's newest release isn't in the index although the run read it: a tag newer than every tag the
 * source has read cleanly was quarantined, or is waiting for its release files. Older tags don't count: a git
 * tag that never got a release stays in the feed for good, and a quarantined release that a newer good one
 * replaced is no longer missing. Either keeps the repo's last full read where it was, so it is stale
 * STALE_AFTER_MS after the last run that had nothing missing (a release still being published clears first).
 */
export function behindReason(doc: Pick<ReleasesDocument, 'seen' | 'quarantined' | 'unpublished'>, sourceId: string): { reason: 'quarantined' | 'waiting'; detail: string } | null {
	const quarantined = doc.quarantined.filter((q) => q.source === sourceId);
	let clean: string | null = null;
	for (const tag of doc.seen[sourceId] ?? []) {
		if (quarantined.some((q) => q.tag === tag)) continue;
		const v = parseAppReleaseTag(tag)?.version;
		if (v && (clean === null || compareAppVersions(v, clean) > 0)) clean = v;
	}
	const newer = (tag: string) => {
		const v = parseAppReleaseTag(tag)?.version;
		return Boolean(v) && (clean === null || compareAppVersions(v as string, clean) > 0);
	};
	// Newest first: the newest quarantined tag names the reason
	const q = quarantined.find((x) => newer(x.tag));
	if (q) return { reason: 'quarantined', detail: `${q.tag}: ${q.reason}` };
	const waiting = Object.entries(doc.unpublished?.[sourceId] ?? {})
		.filter(([tag]) => newer(tag))
		.sort(([a], [b]) => compareAppVersions(parseAppReleaseTag(b)!.version, parseAppReleaseTag(a)!.version));
	if (waiting.length) return { reason: 'waiting', detail: `${waiting[0][0]} since ${waiting[0][1].since}` };
	return null;
}

/** The repo whose releases an app build on a platform installs. */
export function releaseRepoFor(app: AppConfigApp, platform: AppConfigPlatform): AppReleaseRepo | null {
	if (app === 'tools') return 'AlUmmahNowTools';
	if (platform === 'android' || platform === 'androidtv' || platform === 'firetv') return 'AlUmmahNowAndroid';
	if (platform === 'ios' || platform === 'ipados' || platform === 'tvos' || platform === 'macos') return 'AlUmmahNowApple';
	if (platform === 'windows' || platform === 'linux') return 'AlUmmahNowDesktop';
	return null;
}

export interface IndexOptions {
	fetchImpl?: typeof fetch;
	now?: () => Date;
	/** A quarantined release or a refused key list: one admin Errors item each */
	onProblem?: (p: IndexProblem) => void;
	/** Skip the "already running" marker */
	force?: boolean;
	/** The admin's Refresh now: tags still waiting for their release files are looked at now, not on their schedule */
	recheckUnpublished?: boolean;
	/** The bundle ids set in the Mobile apps settings; the App Store is asked about these only (none: not at all) */
	appStoreBundles?: readonly string[];
}

/**
 * One indexing run. Never throws for one source's trouble: a feed or file that can't be read is
 * retried on the next run (the tag is not marked seen); a quarantined manifest is marked seen and
 * reported once.
 */
export async function indexReleases(env: ReleasesEnv, opts: IndexOptions = {}): Promise<IndexResult> {
	const result: IndexResult = { added: [], problems: [], feedErrors: [], keyLists: [], appStoreChecked: 0, rateLimited: [] };
	const kv = env.APP_CONFIG;
	if (!kv) return { ...result, skipped: 'no_kv' };
	const fetchImpl = opts.fetchImpl ?? fetch;
	const now = opts.now ?? (() => new Date());
	if (!opts.force && (await kv.get(RUNNING_KEY))) return { ...result, skipped: 'running' };
	await kv.put(RUNNING_KEY, now().toISOString(), { expirationTtl: 120 });
	try {
		const roots = rootKeys(env.UPDATE_ROOT_KEYS);
		const doc = await readReleases(kv);
		let changed = false;
		if (doc.rev !== INDEX_REV) {
			doc.seen = {};
			doc.rev = INDEX_REV;
			changed = true;
		}
		const keyless = noKeyRepos(doc, env.UPDATE_ROOT_KEYS);
		for (const repo of APP_RELEASE_REPOS) {
			if (keyless.has(repo)) continue;
			// A root key is configured: for good, and nothing unsigned of this repo is offered any more
			if (!doc.rooted.includes(repo)) {
				doc.rooted.push(repo);
				changed = true;
			}
			if (dropUnsigned(doc, repo)) changed = true;
		}
		const problem = (p: IndexProblem) => {
			result.problems.push(p);
			opts.onProblem?.(p);
		};
		const api: ApiState = { refused: false };
		const sources: Source[] = [
			...APP_RELEASE_REPOS.map((repo) => githubSource(fetchImpl, repo, api)),
			...(env.ADMIN_RELEASES ? ADMIN_RELEASE_REPOS.map((repo) => bucketSource(env.ADMIN_RELEASES as R2Bucket, repo)) : []),
		];
		let limitedStatus = null as number | null;
		let githubRead = false;
		const limited = (source: Source, error: unknown): boolean => {
			if (!(error instanceof GithubRateLimitedError)) return false;
			limitedStatus = error.status;
			if (!result.rateLimited.includes(source.id)) result.rateLimited.push(source.id);
			return true;
		};
		const unpublished = (doc.unpublished ??= {});
		let tagReads = 0;
		// Each GitHub repo's outcome this run, for the health record: read in full, or why not
		const outcomes = new Map<AppReleaseRepo, Outcome>();
		const failed = (source: Source, reason: string, detail?: string) => {
			if (!source.private && !outcomes.get(source.repo)?.reason) outcomes.set(source.repo, { reason, ...(detail ? { detail } : {}) });
		};
		for (const source of sources) {
			const repo = source.repo;
			// GitHub said "too many": every other GitHub source waits for the next run too
			if (!source.private && limitedStatus !== null) {
				result.rateLimited.push(source.id);
				failed(source, 'rate_limited');
				continue;
			}
			// Key list first: a rotation or revocation applies to this run's manifests
			try {
				const k = await loadKeyList(source, roots[repo] ?? [], doc.keys[repo], now());
				if (k.accepted) {
					doc.keys[repo] = k.accepted;
					result.keyLists.push({ repo, serial: k.accepted.serial });
					changed = true;
				} else if (k.problem) {
					problem({ source: source.id, repo, tag: 'update-keys', reason: `key_list_${k.problem}` });
					// The repo's trust isn't current: a rotation or revocation in the refused list doesn't apply
					failed(source, `key_list_${k.problem}`);
				}
			} catch (error) {
				if (limited(source, error)) {
					failed(source, 'rate_limited');
					continue;
				}
				logger.warn('[AppUpdates] Key list unreadable; retried next run', { source: source.id, error: error instanceof Error ? error.message : String(error) });
				failed(source, 'key_list_unreadable');
			}
			// Fail closed: once a root key is configured for a repo, nothing of it is indexed (and no tag is marked
			// seen) until a key list signed by that root key has been accepted. Unsigned indexing is only for repos
			// with no root key at all.
			if (!keyless.has(repo) && !doc.keys[repo]) {
				problem({ source: source.id, repo, tag: 'update-keys', reason: 'key_list_not_accepted' });
				failed(source, 'key_list_not_accepted');
				continue;
			}
			let tags: string[];
			let via: SourceHealth['via'] = 'feed';
			try {
				tags = await source.tags();
			} catch (feedError) {
				// The feed can't be read: the `releases/latest` redirect still names the newest release (tokenless too)
				const status = (feedError as { status?: number | string }).status;
				const feedStatus = feedError instanceof GithubRateLimitedError ? feedError.status : (status ?? (feedError instanceof Error ? feedError.message : String(feedError)));
				let latest: string | null = null;
				try {
					latest = source.latestTag ? await source.latestTag() : null;
				} catch (error) {
					if (limited(source, error)) {
						failed(source, 'rate_limited');
						continue;
					}
				}
				if (latest === null) {
					if (limited(source, feedError)) {
						failed(source, 'rate_limited');
						continue;
					}
					result.feedErrors.push({ source: source.id, status: feedStatus });
					failed(source, `feed_${typeof feedStatus === 'number' ? `http_${feedStatus}` : 'unreadable'}`);
					continue;
				}
				logger.warn('[AppUpdates] Release feed unreadable; the newest release was found through releases/latest', { source: source.id, status: feedStatus, tag: latest });
				tags = [latest];
				via = 'latest';
			}
			if (!source.private) githubRead = true;
			const seen = doc.seen[source.id] ?? [];
			const waiting = unpublished[source.id] ?? {};
			// A tag gone from the feed is not waited for any more (the latest redirect names one tag only: no verdict)
			for (const tag of Object.keys(waiting)) {
				if ((via === 'feed' && !tags.includes(tag)) || seen.includes(tag)) {
					delete waiting[tag];
					changed = true;
				}
			}
			// Oldest first, so a pair's newest release is applied last
			for (const tag of tags.filter((t) => !seen.includes(t)).reverse()) {
				const wait = waiting[tag];
				if (wait && !opts.recheckUnpublished && Date.parse(wait.next) > now().getTime()) continue;
				// Enough for one run: the rest stay unseen for the 10-minute catch-up
				if (!source.private && tagReads >= TAG_READS_PER_RUN) {
					failed(source, 'deferred');
					break;
				}
				if (!source.private) tagReads++;
				let outcome: ManifestOutcome;
				let published = true;
				try {
					outcome = await loadManifest(source, tag, doc.keys[repo]);
					if (outcome.kind === 'missing' && !source.private) published = (await source.file(tag, 'SHA256SUMS.txt', SUMS_MAX_BYTES)) !== null;
				} catch (error) {
					if (limited(source, error)) {
						failed(source, 'rate_limited');
						break;
					}
					logger.warn('[AppUpdates] Manifest unreadable; retried next run', { source: source.id, tag, error: error instanceof Error ? error.message : String(error) });
					failed(source, 'manifest_unreadable');
					continue;
				}
				// Neither a manifest nor checksums: a draft, still being published, or a tag that never got a
				// release. Looked at again after an hour, then less and less often (at least daily).
				if (!published) {
					// A Refresh now before the tag's own time leaves its schedule as it was
					if (wait && Date.parse(wait.next) > now().getTime()) continue;
					const checks = (wait?.checks ?? 0) + 1;
					const delay = Math.min(UNPUBLISHED_MAX_WAIT_MS, UNPUBLISHED_FIRST_WAIT_MS * 2 ** (checks - 1)) - CRON_SLACK_MS;
					waiting[tag] = { since: wait?.since ?? now().toISOString(), next: new Date(now().getTime() + delay).toISOString(), checks };
					changed = true;
					continue;
				}
				if (wait) delete waiting[tag];
				seen.unshift(tag);
				changed = true;
				if (outcome.kind === 'missing') continue;
				if (outcome.kind === 'quarantined') {
					const reason = outcome.reason;
					// Already quarantined for the same reason (a rebuild reads it again): kept, not reported again
					const known = doc.quarantined.some((q) => q.source === source.id && q.tag === tag && q.reason === reason);
					doc.quarantined = [{ source: source.id, repo, tag, reason, at: now().toISOString() }, ...doc.quarantined.filter((q) => q.source !== source.id || q.tag !== tag || q.reason !== reason)].slice(0, QUARANTINE_KEPT);
					if (!known) problem({ source: source.id, repo, tag, reason: outcome.reason, detail: outcome.detail });
					continue;
				}
				// Read cleanly now: an earlier quarantine of this tag no longer holds
				doc.quarantined = doc.quarantined.filter((q) => q.source !== source.id || q.tag !== tag);
				// A signed manifest's own yanked list counts like the key list's
				if (outcome.signed && outcome.manifest.yanked.length && doc.keys[repo]) {
					doc.keys[repo]!.yanked = [...new Set([...doc.keys[repo]!.yanked, ...outcome.manifest.yanked])];
				}
				const githubPrerelease = source.isPrerelease ? await source.isPrerelease(tag) : undefined;
				applyManifest(doc, outcome.manifest, outcome.signed, source.private, githubPrerelease);
				result.added.push({ source: source.id, repo, tag, signed: outcome.signed });
			}
			doc.seen[source.id] = seen.slice(0, SEEN_PER_SOURCE);
			if (Object.keys(waiting).length) unpublished[source.id] = waiting;
			else delete unpublished[source.id];
			if (!source.private && !outcomes.has(repo)) {
				// Read in full, yet a newer release may still be missing: quarantined, or waiting for its files
				const behind = behindReason(doc, source.id);
				outcomes.set(repo, behind ? behind : { via });
			}
		}
		if (!Object.keys(unpublished).length) delete doc.unpublished;
		if (limitedStatus !== null) {
			// Written once when the limit starts, not on every limited run
			if (!doc.githubLimitedSince) {
				doc.githubLimitedSince = now().toISOString();
				changed = true;
			}
			const forMs = now().getTime() - Date.parse(doc.githubLimitedSince);
			const details = { status: limitedStatus, sources: result.rateLimited, limitedSince: doc.githubLimitedSince };
			// One line a run. A rate limit that keeps on means no new release or key list gets through.
			if (forMs >= RATE_LIMIT_WARN_AFTER_MS - CRON_SLACK_MS) logger.warn('[AppUpdates] GitHub keeps rate-limiting the release index; releases and key lists are not being read', details);
			else logger.info('[AppUpdates] GitHub rate-limited the release index; the rest waits for the next run', details);
		} else if (githubRead && doc.githubLimitedSince) {
			delete doc.githubLimitedSince;
			changed = true;
		}
		if (dropYanked(doc)) changed = true;
		// At most daily, and only for the bundles that are set up: Apple refuses more from a Worker (HTTP 403)
		const bundles = APP_STORE_BUNDLES.filter((b) => opts.appStoreBundles?.includes(b.bundleId));
		const askedAt = Date.parse(doc.appStoreAskedAt ?? '');
		const due = bundles.length > 0 && !(now().getTime() - askedAt < APP_STORE_EVERY_MS);
		if (due) {
			doc.appStoreAskedAt = now().toISOString();
			changed = true;
		}
		for (const b of due ? bundles : []) {
			try {
				const hit = await lookupAppStore(fetchImpl, b.bundleId, b.mac === true);
				result.appStoreChecked++;
				const before = doc.appStore[b.bundleId];
				if (hit) doc.appStore[b.bundleId] = { ...hit, checkedAt: now().toISOString() };
				else delete doc.appStore[b.bundleId];
				if (before?.version !== hit?.version) changed = true;
			} catch (error) {
				logger.warn('[AppUpdates] App Store lookup failed; kept the last answer', { bundleId: b.bundleId, error: error instanceof Error ? error.message : String(error) });
			}
		}
		if (changed) {
			doc.updatedAt = now().toISOString();
			await kv.put(RELEASES_KEY, JSON.stringify(doc));
		}
		// One small write a run, apart from the index: when each GitHub repo was last read in full, and why not
		result.health = await writeHealth(kv, outcomes, now());
		return result;
	} finally {
		await kv.delete(RUNNING_KEY);
	}
}

/** The App Store bundle of a pair, when it has one. */
export function appStoreBundleFor(app: AppConfigApp, platform: AppConfigPlatform): string | null {
	return APP_STORE_BUNDLES.find((b) => b.app === app && b.platforms.includes(platform))?.bundleId ?? null;
}
