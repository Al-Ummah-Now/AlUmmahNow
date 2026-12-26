/**
 * The release index (wiki AUN-APP-UPDATES §3.2, §3.5, §3.6): which app version is out, per app,
 * platform and channel, built from the signed `app-release.json` each app repo publishes.
 *
 * Runs hourly, on the first 10-minute tick after a repo's release feed changed (checkReleaseFeeds, run.ts), and on
 * the admin's Refresh now. Sources:
 * - each public repo's published GitHub releases, including prereleases; manifests are release assets;
 * - staff-only admin releases: the private release bucket (ADMIN_RELEASES, read-only), never public.
 *
 * Fail closed. A repo whose root-signed key list (`update-keys.json`) has been seen is "keys set
 * up", for good: from then on every manifest must carry a valid signature under its current,
 * non-revoked keys, or it is quarantined (never indexed, never linked) and flags the admin Errors
 * page.
 *
 * Before a repo has a root key (wiki §5.5), its published unsigned releases feed a notice only: a version, never a
 * file, a link or the release's own notes. A published release whose files are still arriving is retried hourly
 * while it is newer than the index; an Apple release has none to wait for (notesOnlyRepo). Drafts and bare tags never reach the index.
 *
 * If rate limits prevent reading releases or their assets, the next run tries again. A sustained limit is logged
 * as a warning.
 *
 * Every read is anonymous. The GitHub REST release list supplies tags and prerelease flags in one request per
 * repo. If the API refuses, the public Releases page still lists published releases. If neither list can be
 * read, the `releases/latest` redirect can still confirm the latest stable release.
 *
 * GitHub requests an hour: one run reads 4 release lists (the REST API: 60 an hour per shared IP) and up to 4 key
 * lists (2 files each, each redirected), about 20 requests. The five ticks between two hourly runs ask each repo's
 * public Atom feed whether it changed: 20 conditional requests to github.com, none to the REST API, answered 304
 * with no body while nothing was released. A changed feed adds one run.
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
import { brandOfEnv, type BrandApps } from '@al-ummah/tenancy';

export const RELEASES_KEY = 'releases';
const RUNNING_KEY = 'releases:running';
/** The index's health record (ReleasesHealth): written once a run, apart from the index so it stays small */
export const HEALTH_KEY = 'releases:health';
/** What each repo's release feed looked like when the index last followed it (FeedMarks): written only on a change */
export const FEEDS_KEY = 'releases:feeds';
/** A GitHub repo not read in full for this long makes the index stale (six hourly runs in a row) */
export const STALE_AFTER_MS = 6 * 3600_000;
/** Tags remembered per source, so a tag is fetched once */
const SEEN_PER_SOURCE = 40;
/** Newest feed entries looked at per run */
const FEED_ENTRIES = 15;
const HISTORY = 5;
/**
 * Quarantine records kept per source, highest versions first. More than a feed holds (FEED_ENTRIES), and records of
 * tags gone from a feed read in full are dropped, so a quarantine that still matters is never cut.
 */
const QUARANTINE_PER_SOURCE = 20;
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
export const CRON_SLACK_MS = 5 * 60_000;
/**
 * Bump to look at every tag again: the next run clears `seen` and reads every tag in each feed again (accepted key
 * lists, entries and quarantine records stay; a release already quarantined for the same reason isn't reported
 * again). 3: re-index tags so existing entries capture GitHub prerelease metadata. 4: an index that marked newer
 * releases seen without indexing them (an older build, or state carried over) catches up. 5: discard old waits
 * inferred from Atom tags and re-index only published releases.
 */
export const INDEX_REV = 5;
/**
 * At most this many GitHub tags are read a run (a rebuild after INDEX_REV, or a long outage); the rest wait for
 * the next 10-minute tick. The index runs in the 10-minute invocation (index.ts), which other sweeps share, so it
 * keeps to about 60 subrequests: a tag is up to 4 (two release assets, each redirected), and each of the 4 repos
 * adds its release list, up to two listing fallbacks and its key list (two files, each redirected).
 */
export const TAG_READS_PER_RUN = 8;
/**
 * The running marker outlives the slowest run: every request has a 10 s timeout and a run makes at most about 80,
 * and a scheduled invocation is stopped after 15 minutes anyway. Only the run that set it removes it.
 */
const RUNNING_TTL_S = 900;
/** Quarantine reasons a newer accepted key list can change: those tags are read again (a rotation) */
const KEY_REASONS: ReadonlySet<string> = new Set(['unknown_key', 'revoked', 'revoked_key']);
/** Repos whose staff-only admin builds are published to the private bucket */
export const ADMIN_RELEASE_REPOS: readonly AppReleaseRepo[] = ['AlUmmahNowDesktop', 'AlUmmahNowApple'];

/** The brand's production App Store apps whose live version Apple's public lookup reports (wiki §3.3). */
export const appStoreBundles = (apps: BrandApps): { app: AppConfigApp; platforms: readonly AppConfigPlatform[]; bundleId: string; mac?: boolean }[] => [
	...(apps.apple?.viewer ? [{ app: 'viewer' as const, platforms: ['ios', 'ipados'] as const, bundleId: apps.apple.viewer }] : []),
	...(apps.apple?.viewerMac ? [{ app: 'viewer' as const, platforms: ['macos'] as const, bundleId: apps.apple.viewerMac, mac: true }] : []),
	...(apps.apple?.studio ? [{ app: 'studio' as const, platforms: ['ios', 'ipados'] as const, bundleId: apps.apple.studio }] : []),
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
	/** The channel the (unverified) manifest names, when it could be read: only to tell a beta from a stable for staleness */
	channel?: AppUpdateChannel;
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
	/**
	 * The tags in `seen` whose verified manifest names the beta channel, per source: a tag's channel once it has left
	 * the entries' history or was yanked (a numeric beta tag such as `v2026.12.06.1` reads as stable otherwise)
	 */
	seenBeta?: Record<string, string[]>;
	/** Repos a root key was ever configured for: they never go back to the unsigned notice */
	rooted: AppReleaseRepo[];
	rev?: number;
	/** Present once a repo's key list was accepted: the repo is then "keys set up" for good */
	keys: Partial<Record<AppReleaseRepo, RepoKeys>>;
	/** Newest first */
	quarantined: QuarantinedRelease[];
	/**
	 * Published releases still missing files, per source: when they are looked at next.
	 */
	unpublished?: Record<string, Record<string, { since: string; next: string; checks: number; missing?: string; channel?: AppUpdateChannel }>>;
	/** Since when GitHub has answered the index with a rate limit, run after run (cleared by a good read) */
	githubLimitedSince?: string;
}

/** One channel's last reads of a GitHub repo */
export interface ChannelHealth {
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
}

/**
 * One GitHub repo's last reads (ReleasesHealth.sources, keyed by repo). The record itself is the stable channel and
 * anything that stops the whole repo; `beta` is there only while the beta channel alone is behind (a beta release
 * quarantined or waiting, or the feed read only through `releases/latest`, which never names a prerelease).
 */
export interface SourceHealth extends ChannelHealth {
	/** Where the last good run found its tags: the release list, or the `releases/latest` redirect (feed failing: `reason`) */
	via?: 'feed' | 'latest';
	beta?: ChannelHealth;
}

export interface ReleasesHealth {
	/** When the last run started */
	runAt: string;
	sources: Partial<Record<AppReleaseRepo, SourceHealth>>;
	/** Set while the stale item is open on the admin Errors page, so it is resolved once */
	staleReportedAt?: string;
}

export interface Staleness {
	stale: boolean;
	/**
	 * Repos not read in full for STALE_AFTER_MS, oldest first. `channel`: `beta` when only the beta channel is behind
	 * (null: every channel)
	 */
	repos: { repo: AppReleaseRepo; channel: AppUpdateChannel | null; since: string | null; reason: string | null; detail: string | null }[];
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
	/**
	 * The stale item on the admin Errors page: `stale` (open it, or refresh it), `resolved` (the first run after it
	 * that has everything) or null. The record already says so; run.ts only tells the Errors page.
	 */
	staleItem?: 'stale' | 'resolved' | null;
	skipped?: 'running' | 'no_kv';
}

export const entryKey = (app: string, platform: string, channel: string) => `${app}/${platform}/${channel}`;

/** Tags by version, newest first (ties keep their order) */
function newestFirst(tags: readonly string[]): string[] {
	const v = (t: string) => parseAppReleaseTag(t)?.version ?? '0.0.0';
	return [...tags].sort((a, b) => compareAppVersions(v(b), v(a)));
}

/** At most QUARANTINE_PER_SOURCE records per source, its highest versions; the list keeps its order (newest first) */
function capQuarantine(list: QuarantinedRelease[]): QuarantinedRelease[] {
	const bySource = new Map<string, QuarantinedRelease[]>();
	for (const q of list) bySource.set(q.source, [...(bySource.get(q.source) ?? []), q]);
	const keep = new Set<QuarantinedRelease>();
	const v = (q: QuarantinedRelease) => parseAppReleaseTag(q.tag)?.version ?? '0.0.0';
	for (const qs of bySource.values()) for (const q of [...qs].sort((a, b) => compareAppVersions(v(b), v(a))).slice(0, QUARANTINE_PER_SOURCE)) keep.add(q);
	return list.filter((q) => keep.has(q));
}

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

/** A tag a public GitHub source releases: an app tag, and not an `admin-` one (staff builds come from the private bucket) */
function publicTag(tag: string): boolean {
	const t = parseAppReleaseTag(tag);
	return t !== null && !t.adminOnly;
}

function publishedReleaseTags(json: string): Map<string, boolean> {
	const data: unknown = JSON.parse(json);
	if (!Array.isArray(data)) throw new Error('invalid GitHub release list');
	const releases = new Map<string, boolean>();
	for (const release of data) {
		if (typeof release?.tag_name !== 'string' || typeof release.draft !== 'boolean' || typeof release.prerelease !== 'boolean') {
			throw new Error('invalid GitHub release');
		}
		if (!release.draft && publicTag(release.tag_name)) releases.set(release.tag_name, release.prerelease);
		if (releases.size >= FEED_ENTRIES) break;
	}
	return releases;
}

/** The public Releases page's table of contents has release IDs, even for releases with no assets. */
function tagsFromReleasesPage(html: string, repo: AppReleaseRepo): string[] {
	const embedded = html.match(/<script type="application\/json" data-target="react-app\.embeddedData">([^<]+)<\/script>/)?.[1];
	const route = embedded && JSON.parse(embedded).payload?.releasesIndexRoute;
	if (route?.repository?.name !== repo || route.repository.ownerLogin !== 'Al-Ummah-Now' || !Array.isArray(route.toc)) {
		throw new Error('invalid GitHub Releases page');
	}
	const tags = new Set<string>();
	for (const item of route.toc) {
		if (typeof item?.id !== 'string' || !/^\d+$/.test(item.id) || typeof item.anchorId !== 'string' || !item.anchorId.startsWith('release-')) {
			throw new Error('invalid GitHub release in Releases page');
		}
		const tag = item.anchorId.slice('release-'.length);
		if (publicTag(tag)) tags.add(tag);
		if (tags.size >= FEED_ENTRIES) break;
	}
	return [...tags];
}

async function fetchWithTimeout(fetchImpl: typeof fetch, url: string, redirect: 'follow' | 'manual' = 'follow', extra: Record<string, string> = {}): Promise<Response> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
	try {
		return await fetchImpl(url, { signal: controller.signal, headers: { 'User-Agent': 'AlUmmahNow-release-index', Accept: '*/*', ...extra }, redirect });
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
	isPrerelease?(tag: string): boolean | undefined;
	/** Whether the source publishes anything at all (the bucket's `index.json`); none: always */
	present?(): Promise<boolean>;
}

/** The tag a `releases/latest` redirect names (`Location: …/releases/tag/<tag>`), or null. */
export function tagFromLatestRedirect(location: string | null, repo: AppReleaseRepo): string | null {
	if (!location) return null;
	let path: string;
	try {
		const url = new URL(location, 'https://github.com/');
		if (url.origin !== 'https://github.com') return null;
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
	return publicTag(tag) ? tag : null;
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

/** A repo's release feed as last followed: its ETag for the conditional request, and a hash of the text for an ETag that changes on its own */
export interface FeedMark {
	etag: string | null;
	hash: string;
}
export type FeedMarks = Partial<Record<AppReleaseRepo, FeedMark>>;

export interface FeedCheck {
	/** Repos whose feed differs from the mark (or has none yet) */
	changed: AppReleaseRepo[];
	/** The marks to save once a run has followed the change (saveFeedMarks) */
	marks: FeedMarks;
}

async function readFeedMarks(kv: KVNamespace): Promise<FeedMarks> {
	const raw = (await kv.get(FEEDS_KEY, { type: 'json' })) as Record<string, Partial<FeedMark>> | null;
	const marks: FeedMarks = {};
	for (const repo of APP_RELEASE_REPOS) {
		const m = raw?.[repo];
		if (typeof m?.hash === 'string') marks[repo] = { hash: m.hash, etag: typeof m.etag === 'string' ? m.etag : null };
	}
	return marks;
}

export const saveFeedMarks = (kv: KVNamespace, marks: FeedMarks): Promise<void> => kv.put(FEEDS_KEY, JSON.stringify(marks));

/**
 * Whether anything was released since the marks: one conditional request per repo to its public Atom feed on
 * github.com (stable and beta releases; not the REST API), 304 with no body while it is unchanged. The feed only
 * says that something changed: it lists bare git tags too, so what is released, and every key and signature check,
 * stays with indexReleases. Writes nothing. A feed that can't be read counts as unchanged (the hourly run still
 * comes). Null after a rate limit: the check stops at once and nothing is followed until the next tick.
 */
export async function checkReleaseFeeds(kv: KVNamespace, fetchImpl: typeof fetch = fetch): Promise<FeedCheck | null> {
	const marks = await readFeedMarks(kv);
	const changed: AppReleaseRepo[] = [];
	for (const repo of APP_RELEASE_REPOS) {
		const mark = marks[repo];
		try {
			const res = await fetchWithTimeout(fetchImpl, `https://github.com/Al-Ummah-Now/${repo}/releases.atom`, 'follow', mark?.etag ? { 'If-None-Match': mark.etag } : {});
			if (rateLimited(res)) {
				logger.info('[AppUpdates] GitHub rate-limited the release feed check; the next tick asks again', { repo, status: res.status });
				return null;
			}
			if (!res.ok) continue;
			const text = await body(res, FEED_MAX_BYTES);
			if (text === 'too_large') continue;
			const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', text))].map((b) => b.toString(16).padStart(2, '0')).join('');
			if (mark?.hash === hash) continue;
			marks[repo] = { etag: res.headers.get('etag'), hash };
			changed.push(repo);
		} catch (error) {
			logger.debug('[AppUpdates] Release feed check failed; the next tick asks again', { repo, error: error instanceof Error ? error.message : String(error) });
		}
	}
	return { changed, marks };
}

function githubSource(fetchImpl: typeof fetch, repo: AppReleaseRepo): Source {
	let releases: Map<string, boolean> | undefined;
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
			const res = await fetchWithTimeout(fetchImpl, `https://api.github.com/repos/Al-Ummah-Now/${repo}/releases?per_page=30`);
			if (res.status === 403 || res.status === 429) {
				// GitHub's anonymous API quota is shared by Workers on the egress IP. The web listing still shows releases.
				const page = await fetchWithTimeout(fetchImpl, `https://github.com/Al-Ummah-Now/${repo}/releases`);
				if (page.ok) {
					const html = await body(page, FEED_MAX_BYTES);
					if (html === 'too_large') throw new Error('GitHub Releases page too large');
					return tagsFromReleasesPage(decode(html), repo);
				}
				if (rateLimited(page)) throw new GithubRateLimitedError(page.status);
			}
			if (rateLimited(res)) throw new GithubRateLimitedError(res.status);
			if (!res.ok) throw Object.assign(new Error(`release list HTTP ${res.status}`), { status: res.status });
			const json = await body(res, FEED_MAX_BYTES);
			if (json === 'too_large') throw Object.assign(new Error('release list too large'), { status: 'too_large' });
			releases = publishedReleaseTags(decode(json));
			return [...releases.keys()];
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
		isPrerelease: (tag) => releases?.get(tag),
	};
}

function bucketSource(bucket: R2Bucket, repo: AppReleaseRepo): Source {
	const get = async (key: string, max: number) => {
		const obj = await bucket.get(key);
		if (!obj) return null;
		if (obj.size > max) return 'too_large' as const;
		return new Uint8Array(await obj.arrayBuffer());
	};
	// Read once a run: `present` and `tags` both need it
	let index: Promise<Uint8Array | null | 'too_large'> | undefined;
	const readIndex = () => (index ??= get(`app-releases/${repo}/index.json`, 64 * 1024));
	return {
		id: `admin:${repo}`,
		repo,
		private: true,
		// A repo with no staff builds in the bucket (Apple) has no index and no key list there: nothing to demand
		present: async () => (await readIndex()) !== null,
		async tags() {
			const raw = await readIndex();
			if (!raw || raw === 'too_large') return [];
			const parsed = JSON.parse(new TextDecoder().decode(raw)) as { tags?: unknown };
			return Array.isArray(parsed.tags) ? parsed.tags.filter((t): t is string => typeof t === 'string' && parseAppReleaseTag(t) !== null).slice(0, FEED_ENTRIES) : [];
		},
		file: (tag, name, max) => get(`app-releases/${repo}/${tag}/${name}`, max),
		keyFile: (name, max) => get(`app-releases/${repo}/${name}`, max),
	};
}

const decode = (b: Uint8Array) => new TextDecoder().decode(b);

type ManifestOutcome = { kind: 'missing' } | { kind: 'ok'; manifest: AppReleaseManifest; signed: boolean } | { kind: 'quarantined'; reason: string; detail?: string; channel?: AppUpdateChannel };

/** The channel a manifest names, trusted for nothing but telling a quarantined beta from a stable */
function channelHint(bytes: Uint8Array): AppUpdateChannel | undefined {
	try {
		const c = (JSON.parse(decode(bytes)) as { channel?: unknown }).channel;
		return c === 'beta' || c === 'stable' ? c : undefined;
	} catch {
		return undefined;
	}
}

/** Fetch and check one tag's manifest under the repo's state (keys set up or not). */
export async function loadManifest(source: Source, tag: string, keys: RepoKeys | undefined): Promise<ManifestOutcome> {
	const bytes = await source.file(tag, 'app-release.json', APP_RELEASE_MANIFEST_MAX_BYTES);
	if (bytes === null) return { kind: 'missing' };
	if (bytes === 'too_large') return { kind: 'quarantined', reason: 'too_large' };
	const sig = await source.file(tag, 'app-release.json.sig', SIG_MAX_BYTES);
	if (keys) {
		const channel = channelHint(bytes);
		if (sig === null) return { kind: 'quarantined', reason: 'missing_signature', channel };
		if (sig === 'too_large') return { kind: 'quarantined', reason: 'bad_signature_file', channel };
		const list = JSON.parse(keys.list) as Parameters<typeof appReleaseTrustFrom>[0];
		const trust = appReleaseTrustFrom(list, { revoked: keys.revoked, yanked: keys.yanked });
		const verified = await verifyAppReleaseManifest(bytes, decode(sig), trust, { repo: source.repo, tag });
		if (verified.ok === true) return { kind: 'ok', manifest: verified.manifest, signed: true };
		const failure = verified as Extract<typeof verified, { ok: false }>;
		return { kind: 'quarantined', reason: failure.reason, detail: failure.detail, channel };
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
/** GitHub could not be read for a tag's notes (an outage or a limit): worth asking again later, not a fault in the request. */
export class ReleaseNotesUnavailableError extends Error {
	constructor(readonly reason: string) {
		super(`Release notes unavailable: ${reason}`);
		this.name = 'ReleaseNotesUnavailableError';
	}
}

/**
 * Retrieve bilingual copy from the same trusted sources used by the app-release index. Notes the index has
 * already verified come from the stored document; only a tag it has not seen asks GitHub, and a GitHub
 * failure there throws ReleaseNotesUnavailableError (retryable) instead of an unhandled error.
 */
export async function readReleaseNotesForTag(kv: KVNamespace | undefined, repo: AppReleaseRepo, tag: string) {
	const doc = await readReleases(kv);
	const entries = Object.values(doc.entries).filter((entry) => entry.repo === repo && entry.tag === tag && entry.signed && !entry.private);
	if (entries.length) return { notes: entries[0].notes, platforms: entries.map(({ app, platform }) => ({ app, platform })) };
	const keys = doc.keys[repo];
	if (!keys) return null;
	let outcome: ManifestOutcome;
	try {
		outcome = await loadManifest(githubSource(fetch, repo), tag, keys);
	} catch (error) {
		throw new ReleaseNotesUnavailableError(error instanceof Error ? error.message : String(error));
	}
	if (outcome.kind !== 'ok' || !outcome.signed) return null;
	return { notes: outcome.manifest.notes, platforms: pairsOf(outcome.manifest) };
}

export async function loadKeyList(source: Source, roots: readonly string[], current: RepoKeys | undefined, now: Date): Promise<{ accepted?: RepoKeys; problem?: string }> {
	if (!roots.length) return {};
	const list = await source.keyFile('update-keys.json', KEY_LIST_MAX_BYTES);
	// Gone after one was accepted: the repo's trust can't be confirmed any more (fail closed)
	if (list === null) return current ? { problem: 'missing' } : {};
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
		...(raw.seenBeta && typeof raw.seenBeta === 'object' && !Array.isArray(raw.seenBeta) ? { seenBeta: raw.seenBeta } : {}),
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

/** One GitHub repo's outcome in a run: read in full, or why not (`reason`: every channel; `beta`: the beta channel only) */
type Outcome = { reason?: string; detail?: string; via?: SourceHealth['via']; feedReason?: string; beta?: { reason: string; detail?: string } };

/** A channel's record after a run: read in full (`okAt`), or the failure, keeping the last full read and when it started */
function foldChannel(before: ChannelHealth, at: string, reason?: string, detail?: string): ChannelHealth {
	if (!reason) return { okAt: at };
	return { ...(before.okAt ? { okAt: before.okAt } : {}), failedAt: at, reason, ...(detail ? { detail } : {}), failingSince: before.failingSince ?? at };
}

/** A repo's record after a run. Exported for tests. */
export function foldHealth(before: SourceHealth, o: Outcome, at: string): SourceHealth {
	if (o.reason) {
		// The whole repo: every channel waits with it. Beta's own record keeps its last full read (a rate limit between
		// two `releases/latest` runs must not hand it stable's)
		return { ...foldChannel(before, at, o.reason, o.detail), ...(before.via ? { via: before.via } : {}), ...(before.beta ? { beta: foldChannel(before.beta, at, o.reason, o.detail) } : {}) };
	}
	// Read through `releases/latest` only: the stable channel is read; the feed's failure stays on the record
	const top: SourceHealth = o.feedReason
		? { okAt: at, via: 'latest', failedAt: at, reason: o.feedReason, failingSince: before.reason && before.failingSince ? before.failingSince : at }
		: { okAt: at, ...(o.via ? { via: o.via } : {}) };
	if (o.beta) {
		// Beta alone is behind: its last full read is its own, or (none kept apart yet) the repo's
		const prior: ChannelHealth = before.beta ?? { ...(before.okAt ? { okAt: before.okAt } : {}), ...(before.reason && before.failingSince ? { failingSince: before.failingSince } : {}) };
		top.beta = foldChannel(prior, at, o.beta.reason, o.beta.detail);
	}
	return top;
}

/** What a run leaves for the Errors page's stale item: open it while stale (refreshed each run), resolve it once after. */
function staleItemAfter(health: ReleasesHealth, at: Date): IndexResult['staleItem'] {
	// The scheduled run starts a little after the hour: 6 h after a read is this run, not the next one
	const stale = indexStaleness(health, new Date(at.getTime() + CRON_SLACK_MS)).stale;
	if (stale) {
		health.staleReportedAt ??= at.toISOString();
		return 'stale';
	}
	if (health.staleReportedAt) {
		delete health.staleReportedAt;
		return 'resolved';
	}
	return null;
}

/**
 * Folds one run's outcomes into the health record and saves it, while the run still holds the running marker. Never
 * throws (the index is already saved).
 */
async function writeHealth(kv: KVNamespace, outcomes: Map<AppReleaseRepo, Outcome>, startedAt: Date): Promise<{ health?: ReleasesHealth; staleItem: IndexResult['staleItem'] }> {
	try {
		const at = startedAt.toISOString();
		const health = (await readReleasesHealth(kv)) ?? { runAt: at, sources: {} };
		health.runAt = at;
		for (const [repo, o] of outcomes) health.sources[repo] = foldHealth(health.sources[repo] ?? {}, o, at);
		const staleItem = staleItemAfter(health, startedAt);
		await kv.put(HEALTH_KEY, JSON.stringify(health));
		return { health, staleItem };
	} catch (error) {
		logger.warn('[AppUpdates] Release index health not saved', { error: error instanceof Error ? error.message : String(error) });
		return { staleItem: null };
	}
}

/** Whether a channel's record is STALE_AFTER_MS past its last full read (never read in full: its first failure) */
function channelStale(s: ChannelHealth, now: Date): boolean {
	// An hourly cron that stops running makes the index stale too, with no failure recorded
	const from = Date.parse(s.okAt ?? s.failingSince ?? '');
	return Number.isFinite(from) && now.getTime() - from >= STALE_AFTER_MS;
}

/**
 * Which GitHub repos the index hasn't read in full for STALE_AFTER_MS. No health record yet (a new
 * environment, or the first run after this shipped) is not stale: nothing is known to be missing.
 * `only`: just these repos (the repo an update check is about). `channel`: an update check's channel (`stable` is
 * not held up by a beta that is behind); none: every channel (the admin page).
 */
export function indexStaleness(health: ReleasesHealth | null, now: Date, only?: readonly AppReleaseRepo[], channel?: AppUpdateChannel): Staleness {
	if (!health) return { stale: false, repos: [], lastOkAt: null };
	const repos: Staleness['repos'] = [];
	for (const repo of only ?? APP_RELEASE_REPOS) {
		const s = health.sources[repo];
		// A repo the runs never looked at (no record) isn't one they failed to read
		if (!s) continue;
		if (channelStale(s, now)) {
			// No failure since the last full read: the index simply hasn't run
			// (a run that read `releases/latest` only did run: its feed reason is no reason for this)
			const idle = !s.failedAt || (s.okAt !== undefined && (s.failedAt < s.okAt || (s.via === 'latest' && s.failedAt === s.okAt)));
			repos.push({ repo, channel: null, since: s.okAt ?? null, reason: idle ? 'not_run' : (s.reason ?? null), detail: idle ? null : (s.detail ?? null) });
		} else if (channel !== 'stable' && s.beta && channelStale(s.beta, now)) {
			repos.push({ repo, channel: 'beta', since: s.beta.okAt ?? null, reason: s.beta.reason ?? 'not_run', detail: s.beta.detail ?? null });
		}
	}
	repos.sort((a, b) => (a.since ?? '').localeCompare(b.since ?? ''));
	return { stale: repos.length > 0, repos, lastOkAt: repos.length ? repos[0].since : null };
}

type Track = AppUpdateChannel;
type Behind = { reason: 'quarantined' | 'waiting'; detail: string };

/**
 * How a source's tags stand against what it has read cleanly, per channel. A tag's channel is the one the index
 * recorded for it, else the one its quarantined (unverified) manifest names, else beta for a prerelease version
 * (`0.1.0-preview.3`), stable otherwise. `feedTags`: the feed this run read (a quarantined tag no longer in it, a
 * deleted mistag, doesn't count); none when the run read only `releases/latest`.
 */
function sourceView(doc: Pick<ReleasesDocument, 'seen' | 'seenBeta' | 'quarantined' | 'entries'>, sourceId: string, feedTags?: readonly string[]) {
	const isPublic = sourceId.startsWith('github:');
	const repo = sourceId.slice(sourceId.indexOf(':') + 1);
	const usable = (tag: string): string | null => {
		const t = parseAppReleaseTag(tag);
		return t && !(isPublic && t.adminOnly) ? t.version : null;
	};
	const known = new Map<string, Track>();
	for (const e of Object.values(doc.entries)) {
		if (e.repo !== repo || e.private === isPublic) continue;
		for (const h of [{ tag: e.tag }, ...e.history]) known.set(h.tag, e.channel === 'beta' ? 'beta' : 'stable');
	}
	for (const tag of doc.seenBeta?.[sourceId] ?? []) if (!known.has(tag)) known.set(tag, 'beta');
	const quarantinedAll = doc.quarantined.filter((q) => q.source === sourceId);
	// A guess only when nothing verified is known: a prerelease part (not build metadata) means beta
	const track = (tag: string, hint?: AppUpdateChannel): Track => known.get(tag) ?? hint ?? ((usable(tag) ?? '').split('+')[0].includes('-') ? 'beta' : 'stable');
	const clean: Record<Track, string | null> = { stable: null, beta: null };
	for (const tag of doc.seen[sourceId] ?? []) {
		const v = usable(tag);
		if (!v || quarantinedAll.some((q) => q.tag === tag)) continue;
		const t = track(tag);
		if (clean[t] === null || compareAppVersions(v, clean[t] as string) > 0) clean[t] = v;
	}
	/** Newer than what its channel has read cleanly (a beta channel also gets the stable releases) */
	const newer = (tag: string, t: Track): boolean => {
		const v = usable(tag);
		if (!v) return false;
		const bases = (t === 'beta' ? [clean.beta, clean.stable] : [clean.stable]).filter((x): x is string => x !== null);
		return bases.every((b) => compareAppVersions(v, b) > 0);
	};
	// Highest version first: the newest quarantined release names the reason, not the last one quarantined
	const quarantined = quarantinedAll
		.filter((q) => usable(q.tag) && (!feedTags || feedTags.includes(q.tag)))
		.sort((a, b) => compareAppVersions(usable(b.tag) as string, usable(a.tag) as string));
	return { usable, track, newer, quarantined };
}

/** Whether a tag waiting for its release files is newer than anything its channel read cleanly (looked at hourly) */
export function waitingIsNew(doc: Pick<ReleasesDocument, 'seen' | 'seenBeta' | 'quarantined' | 'entries'>, sourceId: string, tag: string, channel?: AppUpdateChannel): boolean {
	const v = sourceView(doc, sourceId);
	return v.newer(tag, v.track(tag, channel));
}

/**
 * Why a source's newest release isn't in the index although the run read it, per channel: a tag newer than every
 * tag its channel has read cleanly was quarantined, or is waiting for its release files. A newer verified release
 * supersedes an older pending release for freshness. A current failure keeps the last full read where it was until
 * the index catches up, and becomes stale after STALE_AFTER_MS.
 */
export function behindReason(doc: Pick<ReleasesDocument, 'seen' | 'seenBeta' | 'quarantined' | 'unpublished' | 'entries'>, sourceId: string, feedTags?: readonly string[]): Partial<Record<Track, Behind>> {
	const v = sourceView(doc, sourceId, feedTags);
	const out: Partial<Record<Track, Behind>> = {};
	for (const t of ['stable', 'beta'] as const) {
		const q = v.quarantined.find((x) => v.track(x.tag, x.channel) === t && v.newer(x.tag, t));
		if (q) {
			out[t] = { reason: 'quarantined', detail: `${q.tag}: ${q.reason}` };
			continue;
		}
		const waiting = Object.entries(doc.unpublished?.[sourceId] ?? {})
			.filter(([tag, w]) => v.track(tag, w.channel) === t && v.newer(tag, t))
			.sort(([a], [b]) => compareAppVersions(v.usable(b) as string, v.usable(a) as string));
		if (waiting.length) {
			const [tag, w] = waiting[0];
			out[t] = { reason: 'waiting', detail: `${tag} since ${w.since}${w.missing ? ` (no ${w.missing} yet)` : ''}` };
		}
	}
	return out;
}

/** The repo whose releases an app build on a platform installs. */
export function releaseRepoFor(app: AppConfigApp, platform: AppConfigPlatform): AppReleaseRepo | null {
	// Admin builds come from the private bucket, not GitHub: GitHub's state says nothing about them
	if (app === 'admin') return null;
	if (app === 'tools') return 'AlUmmahNowTools';
	if (platform === 'android' || platform === 'androidtv' || platform === 'firetv') return 'AlUmmahNowAndroid';
	if (platform === 'ios' || platform === 'ipados' || platform === 'tvos' || platform === 'macos') return 'AlUmmahNowApple';
	if (platform === 'windows' || platform === 'linux') return 'AlUmmahNowDesktop';
	return null;
}

/**
 * The Apple apps' repo: its GitHub releases carry no files on purpose. Every Apple app ships through the App Store, and
 * its release is created in one step with the notes alone, so it is complete as published and its tag is never waited
 * for. One that does carry a manifest is read like any other.
 */
const notesOnlyRepo = (repo: AppReleaseRepo): boolean => repo === releaseRepoFor('viewer', 'ios');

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
	// The run's own marker: a run that outlives it never removes the next one's
	const startedAt = now();
	const token = `${startedAt.toISOString()}/${crypto.randomUUID()}`;
	await kv.put(RUNNING_KEY, token, { expirationTtl: RUNNING_TTL_S });
	try {
		const roots = rootKeys(env.UPDATE_ROOT_KEYS);
		const doc = await readReleases(kv);
		let changed = false;
		if (doc.rev !== INDEX_REV) {
			doc.seen = {};
			delete doc.seenBeta;
			delete doc.unpublished;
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
		const sources: Source[] = [
			...APP_RELEASE_REPOS.map((repo) => githubSource(fetchImpl, repo)),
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
		/**
		 * Quarantined tags read again (still bad: kept, not reported again). After a newer key list is accepted (a
		 * rotation: signed by the new key before the list arrived): those quarantined for a key, in every source of the
		 * repo (`github:` and `admin:` share its key list, the second one sees `not_newer`). On Refresh now: every
		 * quarantined tag of the source being read, whatever the reason.
		 */
		const requeue = (match: (q: QuarantinedRelease) => boolean) => {
			for (const q of doc.quarantined) {
				if (!match(q) || !doc.seen[q.source]?.includes(q.tag)) continue;
				doc.seen[q.source] = doc.seen[q.source].filter((t) => t !== q.tag);
				changed = true;
			}
		};
		for (const source of sources) {
			const repo = source.repo;
			// GitHub said "too many": every other GitHub source waits for the next run too
			if (!source.private && limitedStatus !== null) {
				result.rateLimited.push(source.id);
				failed(source, 'rate_limited');
				continue;
			}
			// A bucket with nothing of this repo: no staff builds, so no key list is demanded either. Once it has an
			// index, a missing key list fails closed like GitHub's.
			if (source.present) {
				let present: boolean;
				try {
					present = await source.present();
				} catch (error) {
					// The bucket can't be read (an R2 error): that source waits for the next run; GitHub's results are kept
					logger.warn('[AppUpdates] Admin release bucket unreadable; retried next run', { source: source.id, error: error instanceof Error ? error.message : String(error) });
					continue;
				}
				if (!present) continue;
			}
			// A root key was configured for the repo, yet none is usable now (the variable emptied or mistyped): the key
			// list can't be checked, so nothing of the repo is read under the keys accepted before (fail closed)
			if (!keyless.has(repo) && !roots[repo]?.length) {
				problem({ source: source.id, repo, tag: 'update-keys', reason: 'key_list_not_accepted', detail: 'no root key configured' });
				failed(source, 'key_list_not_accepted');
				continue;
			}
			// Key list first: a rotation or revocation applies to this run's manifests
			try {
				const k = await loadKeyList(source, roots[repo] ?? [], doc.keys[repo], now());
				if (k.accepted) {
					doc.keys[repo] = k.accepted;
					result.keyLists.push({ repo, serial: k.accepted.serial });
					changed = true;
					requeue((q) => q.repo === repo && KEY_REASONS.has(q.reason));
				} else if (k.problem) {
					problem({ source: source.id, repo, tag: 'update-keys', reason: `key_list_${k.problem}` });
					// The repo's trust isn't known to be current (a rotation or revocation may be in the refused list):
					// nothing of it is read until a list is accepted, so no tag is indexed or marked seen under old keys
					failed(source, `key_list_${k.problem}`);
					continue;
				}
			} catch (error) {
				if (limited(source, error)) {
					failed(source, 'rate_limited');
					continue;
				}
				// Same: the list may revoke a key or yank a version. The catch-up reads it again in 10 minutes.
				logger.warn('[AppUpdates] Key list unreadable; retried next run', { source: source.id, error: error instanceof Error ? error.message : String(error) });
				failed(source, 'key_list_unreadable');
				continue;
			}
			// Fail closed: once a root key is configured for a repo, nothing of it is indexed (and no tag is marked
			// seen) until a key list signed by that root key has been accepted. Unsigned indexing is only for repos
			// with no root key at all.
			if (!keyless.has(repo) && !doc.keys[repo]) {
				problem({ source: source.id, repo, tag: 'update-keys', reason: 'key_list_not_accepted' });
				failed(source, 'key_list_not_accepted');
				continue;
			}
			if (opts.recheckUnpublished) requeue((q) => q.source === source.id);
			let tags: string[];
			let via: SourceHealth['via'] = 'feed';
			let feedReason: string | undefined;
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
				// It never names a prerelease: the beta channel stays unread until the feed is back
				feedReason = feedError instanceof GithubRateLimitedError ? 'rate_limited' : `feed_${typeof feedStatus === 'number' ? `http_${feedStatus}` : 'unreadable'}`;
			}
			if (!source.private) githubRead = true;
			// A quarantined tag gone from a feed read in full (a deleted mistag) is no longer kept: a later
			// `releases/latest` run, which can't tell, must not count it again
			if (via === 'feed') {
				const kept = doc.quarantined.filter((q) => q.source !== source.id || tags.includes(q.tag));
				if (kept.length !== doc.quarantined.length) {
					doc.quarantined = kept;
					changed = true;
				}
			}
			// Kept on the document as it grows: what this run reads cleanly counts at once (waitingIsNew)
			const seen = (doc.seen[source.id] ??= []);
			const waiting = unpublished[source.id] ?? {};
			// A tag gone from the feed is not waited for any more (the latest redirect names one tag only: no verdict)
			for (const tag of Object.keys(waiting)) {
				if ((via === 'feed' && !tags.includes(tag)) || seen.includes(tag)) {
					delete waiting[tag];
					changed = true;
				}
			}
			// Read by version so the latest release and any yanks in its manifest take effect before older releases.
			for (const tag of newestFirst(tags.filter((t) => !seen.includes(t)))) {
				const wait = waiting[tag];
				// Waiting for files that never come (an earlier build put it here): looked at now, whatever its schedule
				const notesOnly = !source.private && notesOnlyRepo(repo);
				if (wait && !(notesOnly && !wait.missing) && !opts.recheckUnpublished && Date.parse(wait.next) > now().getTime()) continue;
				// Enough for one run: the rest stay unseen for the 10-minute catch-up
				if (!source.private && tagReads >= TAG_READS_PER_RUN) {
					failed(source, 'deferred');
					break;
				}
				if (!source.private) tagReads++;
				let outcome: ManifestOutcome;
				let missingFiles = false;
				try {
					outcome = await loadManifest(source, tag, doc.keys[repo]);
					if (outcome.kind === 'missing' && !source.private && !notesOnly) missingFiles = (await source.file(tag, 'SHA256SUMS.txt', SUMS_MAX_BYTES)) === null;
				} catch (error) {
					if (limited(source, error)) {
						failed(source, 'rate_limited');
						break;
					}
					logger.warn('[AppUpdates] Manifest unreadable; retried next run', { source: source.id, tag, error: error instanceof Error ? error.message : String(error) });
					failed(source, 'manifest_unreadable');
					continue;
				}
				// GitHub release assets can arrive one at a time. Missing signatures in the private bucket are quarantined.
				const uploading = !source.private && outcome.kind === 'quarantined' && outcome.reason === 'missing_signature' ? 'app-release.json.sig' : undefined;
				// The channel its (unverified) manifest names: a numeric beta tag waiting must not hold up stable
				const waitChannel = uploading && outcome.kind === 'quarantined' ? outcome.channel : undefined;
				// A published release that is still missing its files is retried, even if both assets return 404.
				if (missingFiles || uploading) {
					const what = { ...(uploading ? { missing: uploading } : {}), ...(waitChannel ? { channel: waitChannel } : {}) };
					// An earlier build quarantined it for good: that record no longer holds (it waits now)
					if (uploading && doc.quarantined.some((q) => q.source === source.id && q.tag === tag)) {
						doc.quarantined = doc.quarantined.filter((q) => q.source !== source.id || q.tag !== tag);
						changed = true;
					}
					// A Refresh now before the tag's own time leaves its schedule as it was, but what it waits for is current
					if (wait && Date.parse(wait.next) > now().getTime()) {
						// Its channel changed and it is newer than what that channel read cleanly: back to hourly, so a
						// backed-off schedule (up to a day) doesn't hold the channel up after the signature arrives
						const hourly = now().getTime() + UNPUBLISHED_FIRST_WAIT_MS - CRON_SLACK_MS;
						const next = !source.private && Date.parse(wait.next) > hourly && waitingIsNew(doc, source.id, tag, waitChannel) ? new Date(hourly).toISOString() : wait.next;
						if (wait.missing !== what.missing || wait.channel !== what.channel || next !== wait.next) {
							waiting[tag] = { since: wait.since, next, checks: wait.checks, ...what };
							changed = true;
						}
						continue;
					}
					const checks = (wait?.checks ?? 0) + 1;
					// A tag newer than anything its channel read cleanly is a release on its way: looked at hourly. An
					// older one is retried less and less often.
					const cap = !source.private && waitingIsNew(doc, source.id, tag, waitChannel) ? UNPUBLISHED_FIRST_WAIT_MS : UNPUBLISHED_MAX_WAIT_MS;
					const delay = Math.min(cap, UNPUBLISHED_FIRST_WAIT_MS * 2 ** (checks - 1)) - CRON_SLACK_MS;
					waiting[tag] = { since: wait?.since ?? now().toISOString(), next: new Date(now().getTime() + delay).toISOString(), checks, ...what };
					changed = true;
					continue;
				}
				if (wait) delete waiting[tag];
				seen.push(tag);
				changed = true;
				if (outcome.kind === 'missing') continue;
				if (outcome.kind === 'quarantined') {
					const reason = outcome.reason;
					// Already quarantined for the same reason (a rebuild reads it again): kept, not reported again
					const known = doc.quarantined.some((q) => q.source === source.id && q.tag === tag && q.reason === reason);
					doc.quarantined = capQuarantine([{ source: source.id, repo, tag, reason, at: now().toISOString(), ...(outcome.channel ? { channel: outcome.channel } : {}) }, ...doc.quarantined.filter((q) => q.source !== source.id || q.tag !== tag)]);
					if (!known) problem({ source: source.id, repo, tag, reason: outcome.reason, detail: outcome.detail });
					continue;
				}
				// Read cleanly now: an earlier quarantine of this tag no longer holds
				doc.quarantined = doc.quarantined.filter((q) => q.source !== source.id || q.tag !== tag);
				// A signed manifest's own yanked list counts like the key list's
				if (outcome.signed && outcome.manifest.yanked.length && doc.keys[repo]) {
					doc.keys[repo]!.yanked = [...new Set([...doc.keys[repo]!.yanked, ...outcome.manifest.yanked])];
				}
				const githubPrerelease = source.isPrerelease?.(tag);
				applyManifest(doc, outcome.manifest, outcome.signed, source.private, githubPrerelease);
				if (outcome.manifest.channel === 'beta') ((doc.seenBeta ??= {})[source.id] ??= []).push(tag);
				result.added.push({ source: source.id, repo, tag, signed: outcome.signed });
			}
			// Newest first, whatever order they were read in. Every tag still in the feed stays (an old release edited
			// back into it must not be read again every run); the rest by version up to the limit.
			const inFeed = seen.filter((t) => tags.includes(t));
			const older = newestFirst(seen.filter((t) => !tags.includes(t))).slice(0, Math.max(0, SEEN_PER_SOURCE - inFeed.length));
			doc.seen[source.id] = newestFirst([...inFeed, ...older]);
			if (doc.seenBeta?.[source.id]) {
				const beta = doc.seenBeta[source.id].filter((t, i, all) => doc.seen[source.id].includes(t) && all.indexOf(t) === i);
				if (beta.length) doc.seenBeta[source.id] = beta;
				else delete doc.seenBeta[source.id];
			}
			if (Object.keys(waiting).length) unpublished[source.id] = waiting;
			else delete unpublished[source.id];
			if (!source.private && !outcomes.has(repo)) {
				// Read in full, yet a newer release may still be missing: quarantined, or waiting for its files
				const behind = behindReason(doc, source.id, via === 'feed' ? tags : undefined);
				if (behind.stable) outcomes.set(repo, behind.stable);
				else {
					const beta = behind.beta ?? (feedReason ? { reason: feedReason } : undefined);
					outcomes.set(repo, { via, ...(feedReason ? { feedReason } : {}), ...(beta ? { beta } : {}) });
				}
			}
		}
		if (!Object.keys(unpublished).length) delete doc.unpublished;
		if (doc.seenBeta && !Object.keys(doc.seenBeta).length) delete doc.seenBeta;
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
		const bundles = appStoreBundles(brandOfEnv(env).apps).filter((b) => opts.appStoreBundles?.includes(b.bundleId));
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
		// One small write a run, apart from the index, under the running marker: when each GitHub repo was last read
		// in full, and why not
		const written = await writeHealth(kv, outcomes, startedAt);
		result.health = written.health;
		result.staleItem = written.staleItem;
		return result;
	} finally {
		if ((await kv.get(RUNNING_KEY)) === token) await kv.delete(RUNNING_KEY);
	}
}

/** The App Store bundle of a pair, when it has one. */
export function appStoreBundleFor(apps: BrandApps, app: AppConfigApp, platform: AppConfigPlatform): string | null {
	return appStoreBundles(apps).find((b) => b.app === app && b.platforms.includes(platform))?.bundleId ?? null;
}
