/**
 * The public part of the ops reports (workflow log, job summary): an allow list. Every printed value is a word of
 * a fixed set, a number, a time, a group id or a route made of known words; anything else prints as "other" or "–".
 * No message text, paths, titles, JSON or ids. The full report is sealed (seal.ts).
 */

const APPS = ['web', 'admin-web', 'api-videos', 'admin-api', 'processor', 'scheduler', 'websocket', 'cost-monitor', 'short-links', 'auth', 'status', 'tools', 'media'];
const KINDS = ['boundary', 'unhandled', 'rejection', 'chunk', 'skew', 'fetch', 'http', 'player', 'upload', 'action', 'caught'];
/** Error class names of the platform, our apps and .NET; a browser report can hold any other text as its name. */
const NAMES = [
	'Error', 'TypeError', 'ReferenceError', 'RangeError', 'SyntaxError', 'URIError', 'AggregateError', 'AbortError', 'TimeoutError', 'NetworkError', 'SecurityError',
	'NotAllowedError', 'NotFoundError', 'NotSupportedError', 'NotReadableError', 'InvalidStateError', 'InvalidAccessError', 'DataCloneError', 'QuotaExceededError', 'DOMException',
	'ChunkLoadError', 'LoggedError', 'D1Error', 'TransientStorageError', 'ConcurrentUpdateError', 'R2TranscodeFailed', 'MediaError',
	'Exception', 'IOException', 'HttpRequestException', 'TaskCanceledException', 'OperationCanceledException', 'NotImplementedException', 'NullReferenceException',
	'InvalidOperationException', 'ArgumentException', 'ArgumentNullException', 'UnauthorizedAccessException', 'COMException', 'TusException', 'ImportApiException', 'StepFailedException', 'LocalEncodeException',
];
const SOURCES = ['queue', 'dlq', 'processing', 'email', 'ai', 'admin-job', 'scheduler', 'upload', 'ops', 'status'];
const ITEM_TYPES = [
	'video', 'user', 'channel', 'report', 'review', 'setting', 'settings', 'invite', 'admin-job', 'app-release', 'billing-job', 'channel-move-mail', 'contact-message', 'dead-letter',
	'media-backfill', 'media-backfill-run', 'media-bunny-removal', 'ops-cost', 'ops-resource', 'playlist-add', 'quran-sync', 'status-component', 'status-incident', 'theme-package', 'tier-change', 'tier-request',
];
/** Static words of our routes. A route is printed only as these words and :params. */
const SEGMENTS = new Set(
	('account admin analytics api apps audio auth batches callback captions categories channel channels chunks clips comments community complete content costs create ' +
		'delivery discovery download embed encode errors events explore feed feeds features files hash health help history home images import imports initiate internal items jobs ' +
		'library list live login logout media messages notifications og p playback playlist playlists posts post privacy processing profile profiles progress public quran ' +
		'ranking realtime report reports resume search security sessions settings shorts sidecars sitemaps site studio subscriptions subtitles system thumb token tus unread-count ' +
		'upload uploads users v video videos views watch-history watch-later watch ws').split(' '),
);

const ONE_OF = (list: readonly string[]) => (v: unknown) => (list.includes(v as string) ? (v as string) : 'other');
export const publicApp = ONE_OF(APPS);
export const publicKind = ONE_OF(KINDS);
export const publicName = ONE_OF(NAMES);
export const publicSource = ONE_OF(SOURCES);
export const publicItemType = ONE_OF(ITEM_TYPES);
export const publicGroupId = (v: unknown) => (typeof v === 'string' && /^eg_[0-9a-f]{16}$/.test(v) ? v : '–');
export const publicCount = (v: unknown) => (Number.isSafeInteger(Number(v)) && Number(v) >= 0 && v !== null && v !== '' ? String(Number(v)) : '–');
export const publicStatus = (v: unknown) => (/^[1-5]\d\d$/.test(String(v)) ? String(v) : '–');
/** To the minute: enough to match a deploy, too little to pick out a request. */
export const publicTime = (v: unknown) => {
	const t = typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v) ? Date.parse(v) : v instanceof Date ? v.getTime() : NaN;
	return Number.isFinite(t) ? `${new Date(t).toISOString().slice(0, 16)}Z` : '–';
};
export const publicRoute = (v: unknown) => {
	if (typeof v !== 'string' || !v.startsWith('/') || v.length > 120) return '–';
	const parts = v.slice(1).split('/').slice(0, 8);
	return `/${parts.map((s) => (s === ':id' || s === ':locale' || SEGMENTS.has(s) ? s : ':other')).join('/')}`;
};
const ENVS = ['production', 'stage', 'qa'];
export const publicEnv = ONE_OF(ENVS);

export interface GroupRow {
	id?: unknown; app?: unknown; kind?: unknown; name?: unknown; route?: unknown; status?: unknown; http_status?: unknown; occurrences?: unknown; first_seen?: unknown; last_seen?: unknown; test?: unknown;
}
export interface ActionRow { app?: unknown; source?: unknown; item_type?: unknown; updated_at?: unknown }
/** dropped: GET/HEAD responses the client stopped reading (prod-errors isDroppedConnection), not errors */
export interface LogCount { app: string; warn: number; error: number; dropped?: number; readable: boolean }

/** One source and category of the video review, by what a person decided; `model` and the score bands are for the sealed part. */
export interface ReviewAgreementRow { decision?: unknown; source?: unknown; category?: unknown; version?: unknown; n?: unknown }
export interface ReviewCheckRow { mode?: unknown; video?: unknown; route?: unknown; hold_cause?: unknown; version?: unknown; n?: unknown }
export interface ReviewFigures { checks: ReviewCheckRow[]; findings: ReviewAgreementRow[] }

const REVIEW_SOURCES = ['metadata', 'thumbnail', 'frame', 'transcript', 'image'];
const REVIEW_CATEGORIES = [
	'sexual', 'gore', 'disturbing', 'sexual_explicit_language', 'hate', 'sectarian_hate', 'violent_extremism', 'harassment', 'charity_scam', 'spam', 'impersonation', 'misinfo_health', 'self_harm',
];

/** The version of the rules a check was made with, a constant of the code. */
const publicVersion = (v: unknown) => (typeof v === 'string' && /^(video-review|mod)-v\d{1,3}$/.test(v) ? v : 'other');
const versionsOf = (rows: Array<{ version?: unknown }>) => [...new Set(rows.map((r) => publicVersion(r.version)))].sort();

const FAILURE_KINDS = ['timeout', 'rate_limit', 'server_error', 'unreadable_answer', 'media', 'other'] as const;
const FAILURE_THEN = ['went_on', 'retried', 'gave_up'] as const;
/** Failed steps of the video review: why, and what followed. */
export interface ReviewFailureRow { then: (typeof FAILURE_THEN)[number]; kind: (typeof FAILURE_KINDS)[number]; n: number }

const ANSWERS = ['approve', 'reject', 'waiting', 'recorded'] as const;

/** Counts only: what the check held (or, while it only records, would have held) per source and category, and what people said. */
function reviewFigures(r: ReviewFigures): string[] {
	const count = (v: unknown) => Number(publicCount(v)) || 0;
	const unanswered = (c: ReviewCheckRow) => c.route === 'hold' && (c.hold_cause === 'check_failed' || c.hold_cause === 'budget');
	const checks = versionsOf(r.checks).flatMap((version) => [false, true].flatMap((recorded) => [true, false].map((video) => {
		const mine = r.checks.filter((c) => publicVersion(c.version) === version && (c.mode === 'shadow') === recorded && !!c.video === video);
		const total = (of: ReviewCheckRow[]) => of.reduce((sum, c) => sum + count(c.n), 0);
		const [passed, failed, held] = [total(mine.filter((c) => c.route === 'approve')), total(mine.filter(unanswered)), total(mine.filter((c) => c.route === 'hold' && !unanswered(c)))];
		return passed + held + failed ? `- ${version} ${video ? 'videos' : 'other items'} ${recorded ? 'only recorded' : 'enforced'} checked ${passed + held + failed} ${recorded ? 'would hold' : 'held'} ${held} no answer ${failed}` : '';
	}))).filter(Boolean);
	const rows = new Map<string, Record<(typeof ANSWERS)[number], number>>();
	for (const f of r.findings) {
		const answer = ANSWERS.find((a) => a === f.decision);
		if (!answer) continue;
		const key = `${publicVersion(f.version)} ${ONE_OF(REVIEW_SOURCES)(f.source)} ${ONE_OF(REVIEW_CATEGORIES)(f.category)}`;
		const row = rows.get(key) ?? { approve: 0, reject: 0, waiting: 0, recorded: 0 };
		row[answer] += count(f.n);
		rows.set(key, row);
	}
	return [
		...(checks.length ? checks : ['- nothing checked']),
		...[...rows].sort(([a], [b]) => a.localeCompare(b)).map(([key, n]) => `- found ${key} only recorded ${n.recorded} waiting ${n.waiting} approved ${n.approve} rejected ${n.reject}`),
	];
}

/** The checks of one kind of text with one outcome; the language is for the sealed part. */
export interface TextCheckRow { surface?: unknown; outcome?: unknown; category?: unknown; answer?: unknown; version?: unknown; n?: unknown; missed?: unknown }

const TEXTS: Record<string, string> = { video_metadata: 'titles', video_comment: 'comments', community_post: 'posts', post_comment: 'post comments', live_chat: 'chat' };
const TEXT_CATEGORIES = [
	'S1', 'S2', 'S3', 'S5', 'S6', 'S7', 'S8', 'S9', 'S10', 'S11', 'S12', 'S13', 'S14',
	'sectarian_hate', 'violent_extremism', 'charity_scam', 'impersonation', 'harassment', 'spam', 'sexual', 'misinfo_health', 'religious_authenticity',
];

/** Counts only: how many texts of each kind were checked and flagged, for what, and what people answered. */
function textFigures(rows: TextCheckRow[]): string[] {
	const count = (v: unknown) => Number(publicCount(v)) || 0;
	const sum = (of: TextCheckRow[], field: 'n' | 'missed' = 'n') => of.reduce((total, r) => total + count(r[field]), 0);
	const out: string[] = [];
	for (const [surface, words] of Object.entries(TEXTS)) for (const version of versionsOf(rows)) {
		const name = `${version} ${words}`;
		const mine = rows.filter((r) => r.surface === surface && publicVersion(r.version) === version);
		if (!mine.length) continue;
		const flagged = mine.filter((r) => r.outcome === 'flagged');
		out.push(`- ${name} checked ${sum(mine)} flagged ${sum(flagged)} not checked ${sum(mine.filter((r) => r.outcome === 'not_checked'))} missed ${sum(mine, 'missed')}`);
		const category = (r: TextCheckRow) => ONE_OF(TEXT_CATEGORIES)(r.category);
		for (const c of [...new Set(flagged.map(category))].sort()) {
			const of = flagged.filter((r) => category(r) === c);
			const [right, wrong] = ['right', 'wrong'].map((a) => sum(of.filter((r) => r.answer === a))) as [number, number];
			out.push(`- flagged ${name} ${c} ${sum(of)} right ${right} wrong ${wrong} not answered ${sum(of) - right - wrong}`);
		}
	}
	return out.length ? out : ['- nothing checked'];
}

export interface ErrorsData {
	/** Null: not readable */
	texts: TextCheckRow[] | null;
	/** Null: not readable */
	reviews: ReviewFigures | null;
	/** Null: not readable */
	reviewFailures: ReviewFailureRow[] | null;
	env: unknown;
	since: Date;
	until: Date;
	groups: GroupRow[] | null;
	actions: ActionRow[] | null;
	collectorFailures: number | null;
	logs: LogCount[];
}

/** One group without its id and times, e.g. "api-videos http other /api/watch-history/:id/progress status 500". */
const groupWords = (g: GroupRow) => `${publicApp(g.app)} ${publicKind(g.kind)} ${publicName(g.name)} ${publicRoute(g.route)} status ${publicStatus(g.http_status)}`;

/** Open needs-action items by kind. */
function actionKinds(actions: ActionRow[]): Map<string, number> {
	const kinds = new Map<string, number>();
	for (const a of actions) {
		const key = `${publicApp(a.app)} ${publicSource(a.source)} ${publicItemType(a.item_type)}`;
		kinds.set(key, (kinds.get(key) ?? 0) + 1);
	}
	return kinds;
}

/** The same allow list as data, for the routine that compares runs (error-routine.ts). Null: not readable. */
export interface ErrorSummary {
	groups: { id: string; line: string; test: boolean }[] | null;
	actions: Record<string, number> | null;
}

export function publicSummary(d: Pick<ErrorsData, 'groups' | 'actions'>): ErrorSummary {
	return {
		groups: d.groups?.map((g) => ({ id: publicGroupId(g.id), line: `${groupWords(g)} count ${publicCount(g.occurrences)}`, test: !!g.test })).filter((g) => g.id !== '–') ?? null,
		actions: d.actions ? Object.fromEntries([...actionKinds(d.actions)].sort()) : null,
	};
}

/** The public lines of prod-errors. */
export function publicErrors(d: ErrorsData): string[] {
	const out = [`# Errors: ${publicEnv(d.env)}, ${publicTime(d.since)} to ${publicTime(d.until)}`, '', '## Error groups'];
	if (!d.groups) out.push('not readable');
	else {
		out.push(`${d.groups.length} groups`);
		for (const g of d.groups) {
			out.push(`- ${publicGroupId(g.id)} ${groupWords(g)} count ${publicCount(g.occurrences)} first ${publicTime(g.first_seen)} last ${publicTime(g.last_seen)}${g.test ? ' test' : ''}`);
		}
	}
	out.push('', '## Open needs-action items');
	if (!d.actions) out.push('not readable');
	else {
		out.push(`${d.actions.length} open`);
		for (const [key, n] of [...actionKinds(d.actions)].sort()) out.push(`- ${key} count ${n}`);
	}
	out.push('', '## Cost collector', d.collectorFailures === null ? 'not readable' : `${publicCount(d.collectorFailures)} failed runs`);
	out.push('', '## Video review (60 days)', ...(d.reviews ? reviewFigures(d.reviews) : ['not readable']));
	out.push('', '## Video review: failed steps (logs)');
	if (!d.reviewFailures) out.push('not readable');
	else if (!d.reviewFailures.length) out.push('- none');
	else for (const f of d.reviewFailures) out.push(`- ${ONE_OF(FAILURE_THEN)(f.then)} ${ONE_OF(FAILURE_KINDS)(f.kind)} ${publicCount(f.n)}`);
	out.push('', '## Titles and comments (60 days)', ...(d.texts ? textFigures(d.texts) : ['not readable']));
	out.push('', '## Logs (events)');
	for (const l of d.logs) out.push(l.readable ? `- ${publicApp(l.app)} warn ${publicCount(l.warn)} error ${publicCount(l.error)}${l.dropped ? ` dropped ${publicCount(l.dropped)}` : ''}` : `- ${publicApp(l.app)} not readable`);
	return out;
}

export interface MediaData {
	env: unknown;
	since: Date;
	until: Date;
	deployments: number | null;
	backlog: { queue: number | null; dlq: number | null };
	containers: number | null;
	starts: { n: number; p50: number; p95: number } | null;
	logs: LogCount[];
	/** --mode status: rows per list (media-diagnostics STATUS_SQL) */
	status?: Partial<Record<string, number | null>>;
	/** --mode captions: rows per list (media-diagnostics CAPTIONS_SQL, BUDGET_SQL) */
	captions?: Partial<Record<string, number | null>>;
	/** --mode fallbacks: playback fallbacks per client class, family and reason (counts only) */
	fallbacks?: Record<string, number>;
}

/** The status mode's lists, by name: nothing else is printed */
/** Fallback count keys: fixed words only (client class, UA family word, reason code, join, video tallies) */
const FALLBACK_KEY = /^(?:(?:(?:zone|watch):)?client:(?:viewer|bot|unknown)|(?:(?:zone|watch):)?family:[a-z-]{1,20}|reason:[a-z_:0-9]{1,32}|joined:(?:yes|no)|videos(?::(?:viewer-any|bot-only|unknown-any))?|bunny-only:(?:read|failed))$/;
const STATUS_LISTS = ['counts', 'errors', 'r2FailedShownOtherwise', 'jobsStuck', 'noJob', 'uploadFailedShownOtherwise', 'active', 'failed', 'processingDayOld'];

/** The captions mode's lists, by name: row counts only */
const CAPTION_LISTS = ['jobs', 'createdPerDay', 'finishedPerDay', 'activeDuplicates', 'allDuplicates', 'waitingPerVideo', 'waitingProgress', 'waitingErrors', 'budget', 'usage', 'features'];

/** The public lines of media-diagnostics. */
export function publicMedia(d: MediaData): string[] {
	const n = (v: number | null) => (v === null ? 'not readable' : publicCount(Math.round(v)));
	if (d.captions) {
		return [
			`# Media diagnostics (captions): ${publicEnv(d.env)}, ${publicTime(d.until)}`,
			'',
			...CAPTION_LISTS.map((name) => `- ${name} ${name in d.captions! ? n(d.captions![name] ?? null) : 'not read'}`),
		];
	}
	if (d.fallbacks) {
		return [
			`# Media diagnostics (fallbacks): ${publicEnv(d.env)}, ${publicTime(d.since)} to ${publicTime(d.until)}`,
			'',
			...Object.entries(d.fallbacks)
				.filter(([k]) => FALLBACK_KEY.test(k))
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([k, v]) => `- ${k} ${publicCount(v)}`),
		];
	}
	if (d.status) {
		return [
			`# Media diagnostics (status): ${publicEnv(d.env)}, ${publicTime(d.until)}`,
			'',
			...STATUS_LISTS.map((name) => `- ${name} ${name in d.status! ? n(d.status![name] ?? null) : 'not read'}`),
		];
	}
	return [
		`# Media diagnostics: ${publicEnv(d.env)}, ${publicTime(d.since)} to ${publicTime(d.until)}`,
		'',
		`- deployments read ${n(d.deployments)}`,
		`- transcode queue backlog ${n(d.backlog.queue)}`,
		`- transcode dead letters ${n(d.backlog.dlq)}`,
		`- container applications ${n(d.containers)}`,
		d.starts ? `- transcode starts (30 days) ${publicCount(d.starts.n)}, p50 ${publicCount(Math.round(d.starts.p50))} ms, p95 ${publicCount(Math.round(d.starts.p95))} ms` : '- transcode starts not readable',
		...d.logs.map((l) => (l.readable ? `- logs ${publicApp(l.app)} warn ${publicCount(l.warn)} error ${publicCount(l.error)}` : `- logs ${publicApp(l.app)} not readable`)),
	];
}
