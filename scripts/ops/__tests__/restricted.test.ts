import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mediaLogLines } from '../media-diagnostics.ts';
import { logLines, newestKeepingFailures, pathLines } from '../prod-errors.ts';
import { leftOutLine, messageTemplate, placeLog, restrictedPath, restrictedText, unrestricted } from '../restricted.ts';

const ID = '9a66ebfa-a5c7-47d1-a2ac-2708ce3d6d4a';
let n = 0;
const line = (message: string, source: object = {}, url?: string, requestId = `r${n++}`) => ({
	timestamp: 1_800_000_000_000,
	source: { level: 'error', message, ...source },
	$metadata: { message, level: 'error' },
	$workers: { requestId, ...(url ? { event: { request: { method: 'GET', url: `https://x.example${url}` }, response: { status: 500 } } } : {}) },
});

/** One per tag, path, source file and word: none may be in the report. SECRET is in every one of them. */
const RESTRICTED = [
	...['[CSAM]', '[ChildSafety]', '[SafetyMail]', '[ReportRetention]', '[GuestReport]', '[guest-report]', '[ImageOwners]', '[csam]'].map((t) => line(`${t} SECRET`, {}, '/api/x')),
	line('[2026-11-25T10:00:00Z] [SafetyMail] SECRET', {}, '/api/x'),
	...['/api/csam', `/api/csam/${ID}/hold`, '/internal/csam/x', '/internal/guest-reports', '/webhooks/cloudflare/notifications', '/moderation/csam', `/en/moderation/csam/${ID}`, '/ar/moderation/csam'].map((p) => line('[Api] SECRET', {}, p)),
	line('[Api] slow SECRET request GET /internal/guest-reports 200', {}, '/x'),
	line('[Api] SECRET', { path: '/internal/guest-reports' }, '/x'),
	line('[Api] SECRET', { url: `https://x.example/webhooks/cloudflare/notifications?a=1` }, '/x'),
	...['src/lib/moderation/childSafety.ts:1:2', 'src/lib/moderation/safetyMail.ts', 'apps/admin-api/src/lib/moderation/retention.ts:4', 'src/lib/moderation/takedown.ts', 'src/endpoints/moderation/GuestReportSubmit.ts:9', 'src/lib/guest-report-limits.ts', 'src/lib/csam/contain.ts', 'src/routers/csam.router.ts'].map((f) => line('[Api] SECRET', { stack: `Error: SECRET\n    at f (${f})` }, '/x')),
	line('[Api] SECRET', { module: 'lib/moderation/takedown' }, '/x'),
	line('[Content] Item under a takedown refused SECRET', { userId: 'SECRET', type: 'video', id: 'SECRET' }, '/api/content/videos/1'),
	line('[guest-report] admin-api unreachable SECRET', {}, '/api/report'),
	line('[Api] D1_ERROR: no such table: csam_cases SECRET', {}, '/x'),
	line('[Api] SECRET', { deep: { list: [{ child_safety: 1 }] } }, '/x'),
	line('[Api] SECRET', { kind: 'Child Safety' }, '/x'),
	line('csam SECRET'),
];

test('every restricted line is left out of both listings, and counted', () => {
	const ordinary = line('[Media] Job failed', { videoId: ID, stage: 'probe' }, '/internal/media/events');
	const logs = logLines([...RESTRICTED, ordinary]);
	assert.equal(logs.leftOut, RESTRICTED.length);
	assert.equal(logs.error, 1, 'nor counted as errors in the public part');
	assert.doesNotMatch(logs.lines.join('\n'), /SECRET|csam|child.?safety|guest-report|SafetyMail|Retention|takedown/i);
	const paths = pathLines([...RESTRICTED, ordinary], ['/']);
	assert.doesNotMatch(paths.lines.join('\n'), /SECRET|csam|child.?safety|guest-report|SafetyMail|Retention|takedown/i);
	assert.ok(paths.leftOut >= RESTRICTED.length - 1);
	assert.match(paths.lines.join('\n'), /Job failed/);
});

test('media diagnostics: the same lines are left out and counted, for every Worker', () => {
	const ordinary = line('[Media] Job failed', { videoId: ID, stage: 'probe' }, '/internal/media/events');
	for (const media of [true, false]) {
		const r = mediaLogLines([...RESTRICTED, ordinary], { media });
		assert.deepEqual([r.leftOut, r.error, r.warn], [RESTRICTED.length, 1, 0]);
		assert.doesNotMatch(r.lines.join('\n'), /SECRET|csam|child.?safety|guest-report|SafetyMail|Retention|takedown/i);
		assert.ok(r.lines.join('\n').includes(ID), 'the rest keeps its fields');
	}
	// The request's path is on an info line of the same request
	const info = line('[Api] SECRET', {}, '/api/csam/1', 'm');
	info.source.level = info.$metadata.level = 'info';
	assert.equal(mediaLogLines([info, line('[Api] plain', {}, undefined, 'm')]).leftOut, 1);
	// No tag and no path: the media Worker's lines never have one
	const bare = line(`Job ${ID} failed`, { videoId: ID });
	assert.doesNotMatch(mediaLogLines([bare]).lines.join('\n'), /9a66ebfa/);
	assert.ok(mediaLogLines([bare], { media: true }).lines.join('\n').includes(ID));
	assert.equal(mediaLogLines([{ ...bare, $metadata: { message: 'x', level: 'info' }, $container: { placementId: 'pl' } }], { allLevels: true, media: true }).lines.length, 2);
});

test('everything else keeps its fields, ids and extra', () => {
	const text = logLines([line('[Media] Job failed', { videoId: ID, stage: 'probe', caseId: 'c1' }, '/internal/media/events')]).lines.join('\n');
	for (const part of [ID, 'probe', 'caseId', '/internal/media/events']) assert.ok(text.includes(part), part);
	for (const path of ['/report', '/en/report', '/api/report', '/api/moderation/reports', '/api/review/1', '/moderation/ai', '/moderation/reports/1', '/webhooks/cloudflare', '/webhooks/cloudflare/other', '/api/csamples']) assert.equal(restrictedPath(path), path === '/api/csamples', path);
});

test('a line of a restricted request goes even when it says nothing itself', () => {
	const logs = logLines([line('[Api] SECRET', {}, '/api/csam/1', 'same'), line('[Api] plain', {}, undefined, 'same'), line('[Api] other', {}, undefined, 'else')]);
	assert.equal(logs.leftOut, 2);
	assert.match(logs.lines.join('\n'), /other/);
	assert.doesNotMatch(logs.lines.join('\n'), /plain/);
	// The line that names the area may be an info line
	const info = line('[Api] SECRET', {}, '/api/csam/1', 'q');
	info.source.level = info.$metadata.level = 'info';
	assert.equal(logLines([info, line('[Api] plain', {}, undefined, 'q')]).leftOut, 1);
});

test('a line with neither tag nor path prints only the template of its message', () => {
	const text = logLines([line(`Job ${ID} of "A title" for a@b.example failed 3 times at https://x.example/v/1 with Some detail`, { videoId: ID, other: 'field' })]).lines.join('\n');
	assert.match(text, /Job # of … for … failed # times at … with Some detail/);
	assert.doesNotMatch(text, /9a66ebfa|title|example|field/);
	assert.equal(messageTemplate(undefined), '');
	assert.equal(placeLog(line('[Media] x'), ''), 'full');
	assert.equal(placeLog(line('x', {}, '/y'), '/y'), 'full');
	assert.equal(placeLog(line('x'), ''), 'template');
});

test('an Auth line without a path (its schedule) keeps its fields: they say why', () => {
	// Production 2026-12-26: only "# [ADMIN] [WARN] Release notes indexing failed | #" was in the report
	const auth = (message: string) => ({ timestamp: Date.parse('2026-12-26T10:10:08Z'), source: { level: 'warn', message }, $metadata: { message, level: 'warn' }, $workers: { eventType: 'scheduled' } });
	const why = '{"jobKind":"feed","attempt":1,"category":"timeout","httpStatus":null,"willRetry":true}';
	const text = logLines([auth(`[2026-12-26T10:10:08.375Z] [ADMIN] [WARN] Release notes indexing failed | ${why}`)]).lines.join('\n');
	assert.ok(text.includes(why), text);
	// The restricted areas stay out, and a time alone is no tag
	assert.equal(logLines([auth('[2026-12-26T10:10:08.375Z] [ADMIN] [WARN] Report removed | {"kind":"csam"}')]).leftOut, 1);
	assert.equal(placeLog(auth('[2026-12-26T10:10:08.375Z] Job failed'), ''), 'template');
});

test('groups and items: any key or value of these areas, their latest sample included', () => {
	const rows = [{ row: { id: 'eg_1', message: 'R2TranscodeFailed', name: 'x' }, ev: { extra: JSON.stringify({ videoId: ID }) } }, { row: { id: 'eg_2', message: 'x' }, ev: { stack: 'at f (src/lib/moderation/takedown.ts:1)' } }, { row: { id: 'eg_3', route: '/internal/guest-reports' }, ev: null }, { row: { id: 'eg_4', message: 'x', alert: 'child-safety-mail' }, ev: undefined }, { row: { id: 'eg_5' }, ev: { extra: '{"key":"csam:1"}' } }];
	const { rows: kept, leftOut } = unrestricted(rows);
	assert.deepEqual([kept.map((r) => r.row.id), leftOut], [['eg_1'], 4]);
	assert.equal(restrictedText({ title: 'Email not sent', detail: '[SafetyMail] x' }), true);
});

test('the count is numbers only', () => {
	assert.equal(leftOutLine({ lines: 3, groups: 1, items: 0 }), '3 restricted lines, 1 restricted groups, 0 restricted items left out');
	assert.equal(leftOutLine({ lines: 0, groups: null, items: null }), '0 restricted lines, unknown restricted groups, unknown restricted items left out');
});

test('matching stays linear on long text', () => {
	const started = Date.now();
	for (const text of ['/a'.repeat(200_000), '['.repeat(200_000), '"'.repeat(200_000), 'child '.repeat(100_000), '/'.repeat(200_000)]) {
		restrictedText(text);
		messageTemplate(text);
	}
	assert.ok(Date.now() - started < 3000);
});

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
/** The source files whose log lines may never be in the report. */
const SOURCES = [
	'apps/admin-api/src/lib/csam.ts', 'apps/admin-api/src/routers/csam.router.ts', 'apps/admin-api/src/endpoints/moderation/GuestReportSubmit.ts', 'apps/admin-api/src/lib/guest-report-limits.ts',
	...['childSafety', 'safetyMail', 'retention', 'takedown'].map((f) => `apps/admin-api/src/lib/moderation/${f}.ts`),
	'apps/api-videos/src/lib/csam', 'apps/api-videos/src/routers/csam.router.ts', 'apps/web/src/app/api/report/route.ts',
	'apps/admin-web/src/app/(protected)/moderation/csam', 'apps/admin-web/src/app/api/csam', 'apps/admin-web/src/lib/api/csam.ts', 'packages/shared-types/src/csam.ts',
];
const files = (path: string): string[] => (statSync(join(ROOT, path)).isDirectory() ? readdirSync(join(ROOT, path)).flatMap((f) => files(`${path}/${f}`)) : /\.tsx?$/.test(path) ? [path] : []);
/** A quoted text that starts with a tag, as the first thing given to a logger or put into a log message. */
const tagsOf = (source: string) => [...source.matchAll(/['"`](\[[A-Za-z][A-Za-z0-9 _.:-]{0,60}\]) /g)].map((m) => m[1]!);

test('every log tag of the restricted source files is left out (a new one fails here)', () => {
	const found = new Map<string, string>();
	for (const path of SOURCES.flatMap(files)) for (const tag of tagsOf(readFileSync(join(ROOT, path), 'utf8'))) found.set(tag, path);
	assert.ok(found.size >= 6, [...found.keys()].join(' '));
	for (const [tag, path] of found) assert.equal(restrictedText(`${tag} x`), true, `${tag} (${path}) is not in TAGS`);
	assert.equal(restrictedText('[Unheard] x'), false);
});

test('every log message of the restricted source files has a covered tag or word', () => {
	for (const path of SOURCES.flatMap(files)) {
		const source = readFileSync(join(ROOT, path), 'utf8');
		for (const m of source.matchAll(/(?:logger|console)\.(?:debug|info|warn|error|log)\(\s*(['"`])((?:(?!\1)[^\\\n]|\\.){0,300})\1/g)) {
			assert.equal(restrictedText(m[2]), true, `${path}: ${m[2]}`);
		}
	}
});

test('--paths: a busy path keeps its old failures, with the error field of the line', () => {
	const ok = (i: number) => ({ timestamp: 1_800_000_100_000 + i, source: { level: 'info', message: 'ok' }, $metadata: { message: 'ok', level: 'info' }, $workers: { requestId: `ok${i}`, event: { request: { method: 'POST', url: 'https://x.example/api/admin/import/items/1/translations' }, response: { status: 200 } } } });
	const failed = line('[AdminImport] Request failed', { error: 'D1_ERROR: storage busy' }, '/api/admin/import/items/1/translations', 'old');
	const r = pathLines([failed, ...Array.from({ length: 300 }, (_, i) => ok(i))], ['/api/admin/import/']);
	assert.equal(r.lines.length - 1, 200);
	assert.match(r.lines[1]!, /Request failed · D1_ERROR: storage busy/);
});

test('newestKeepingFailures: oldest first, failures kept, the rest newest', () => {
	const at = (t: number, status: number) => ({ e: { timestamp: t, $workers: { event: { response: { status } } } } });
	const kept = newestKeepingFailures([at(5, 200), at(1, 500), at(4, 200), at(3, 200)], 2);
	assert.deepEqual(kept.map((x) => x.e.timestamp), [1, 5]);
});

test('a GET the client stopped reading is counted as dropped, not as an error', () => {
	const lost = (method: string, source: object) => ({
		timestamp: 1_800_000_000_000,
		source: { message: 'Network connection lost.', ...source },
		$metadata: { message: 'Network connection lost.', level: 'error' },
		$workers: { requestId: `d${n++}`, event: { request: { method, url: 'https://x.example/original' } } },
	});
	const runtime = { exception: { name: 'Error', timestamp: 1 } };
	const logs = logLines([lost('GET', runtime), lost('HEAD', runtime), lost('POST', runtime), lost('GET', { app: 'media', msg: 'Network connection lost.' }), line('[Api] Real failure', {}, '/x')]);
	assert.equal(logs.dropped, 2);
	assert.equal(logs.error, 3, 'a POST, a line the Worker wrote itself and a real failure stay errors');
	assert.match(logs.lines[0]!, /2 of them connections the client dropped/);
	assert.match(logs.lines.join('\n'), /\[dropped\] GET \/original Network connection lost\./);
});
