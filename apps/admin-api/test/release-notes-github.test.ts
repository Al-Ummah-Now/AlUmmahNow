/**
 * The release-notes indexer against GitHub (lib/release-notes-index.ts, release-notes-source.ts): it must never need
 * the REST API (60 anonymous requests an hour per IP address, and Workers share theirs with other customers), must
 * wait out a rate limit, and must clear its Errors items once a later attempt works.
 */
import { afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import legacy from '../src/lib/release-notes-legacy';
import { consumeReleaseNotes, requestReleaseScan, retryReleaseJob } from '../src/lib/release-notes-index';
import { GitHubLimitError, releaseFetch, releaseSubjects, releaseText } from '../src/lib/release-notes-source';
import { consumeErrorQueue, type ErrorIngestMessage } from '../src/endpoints/errors/ErrorsIngest';
import { RELEASE_ATTEMPTS_SQL } from '../../../scripts/ops/prod-errors';
import { logger } from '../src/lib/logger';
import { safeReleaseReason } from '../src/lib/release-notes-reason';
import { sqliteD1 } from './d1-sqlite';

type Env = Parameters<typeof consumeReleaseNotes>[1];
type Work = { id: string; revision: string };
const QUEUE = 'al-ummah-now-release-notes';
const NOW = Date.parse('2026-12-13T14:00:00Z');
const org = 'https://github.com/Al-Ummah-Now';

let db: D1Database;
let env: Env;
let sent: Work[];
let ingested: ErrorIngestMessage[];
let calls: string[];
/** Tags per repo, newest first, as the releases feed lists them */
let tags: Record<string, string[]>;
let publishedAt: string;
/** Answers before the defaults below */
let answer: (url: string, init?: RequestInit) => Response | undefined;
let verified: unknown;

const entry = (tag: string) => `<entry><id>tag:github.com,2008:Repository/12/${tag}</id>
  <updated>${publishedAt}</updated><content type="html">&lt;p&gt;Notes for ${tag}&lt;/p&gt;</content></entry>`;

function gitHub(url: string): Response {
  const target = new URL(url);
  const [, , repo, section, kind, , file] = target.pathname.split('/');
  if (section === 'releases.atom') {
    const all = tags[repo] ?? [];
    const after = target.searchParams.get('after');
    const start = after ? all.indexOf(after) + 1 : 0;
    return new Response(`<feed>${all.slice(start, start + 10).map(entry).join('')}</feed>`);
  }
  if (kind === 'download' && file === 'SHA256SUMS.txt') return new Response(null, { status: 302, headers: { Location: 'https://files.example/sums' } });
  if (section === 'compare') return new Response('');
  return new Response(null, { status: 404 });
}

beforeEach(async () => {
  mock.timers.enable({ apis: ['Date'], now: NOW });
  db = sqliteD1();
  sent = [];
  ingested = [];
  calls = [];
  tags = {};
  publishedAt = '2026-12-01T00:00:00Z';
  answer = () => undefined;
  verified = null;
  env = {
    REPORTS_DB: db, ENVIRONMENT: 'test', INTERNAL_API_KEY: 'key',
    RELEASE_NOTES_QUEUE: { send: async (work: Work) => { sent.push(work); } },
    ERRORS_QUEUE: { send: async (message: ErrorIngestMessage) => { ingested.push(message); } },
    VIDEOS: { fetch: async () => Response.json({ success: true, result: verified }) },
  } as unknown as Env;
  mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    return answer(url, init) ?? gitHub(url);
  });
  // The recorded rollouts (release-notes-legacy.ts) are queued by earlier scans: not what these tests are about
  await db.prepare("INSERT INTO release_notes_backfill (repo, page) VALUES ('AlUmmahNow-workflow', ?), ('AlUmmahNow-editorial-history', ?)")
    .bind(legacy.length, legacy.length).run();
});
afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

async function deliver(work: Work, attempts = 1, queue = QUEUE) {
  let outcome: 'ack' | { delaySeconds?: number } | undefined;
  await consumeReleaseNotes({
    queue,
    messages: [{ id: work.id, body: work, attempts, ack() { outcome = 'ack'; }, retry(options?: { delaySeconds?: number }) { outcome = options ?? {}; } }],
  } as Parameters<typeof consumeReleaseNotes>[0], env);
  return outcome;
}
async function scan() {
  await requestReleaseScan(env, true);
  const work = sent.find(({ id }) => id === 'scan');
  assert.ok(work, 'the scan was queued');
  sent = sent.filter((item) => item !== work);
  return deliver(work);
}
const job = (id: string) => db.prepare('SELECT * FROM release_notes_jobs WHERE id = ?').bind(id)
  .first<{ state: string; attempt: number; reason: string | null; retry_at: string | null; revision: string; source: string }>();
async function addJob(id: string, state: string, updatedAt: string, retryAt: string | null = null) {
  const [repo, tag] = id.split(':');
  await db.prepare('INSERT INTO release_notes_jobs (id, repo, tag, revision, state, attempt, reason, source, updated_at, retry_at) VALUES (?, ?, ?, ?, ?, 5, ?, ?, ?, ?)')
    .bind(id, repo, tag, 'legacy', state, 'GitHub returned HTTP 403', JSON.stringify({ repo, tag, body: '', publishedAt: '2026-12-01T00:00:00Z', published: true, backfill: true }), updatedAt, retryAt).run();
}
const limited = (headers: Record<string, string> = {}, status = 403) => new Response('rate limit exceeded', { status, headers });

test('a scan reads each release feed once and never asks the REST API', async () => {
  tags = { AlUmmahNow: ['v2026.12.13', 'v2026.12.12.5'], AlUmmahNowTools: ['v2026.12.12.4', 'v2026.12.12.3'] };
  assert.equal(await scan(), 'ack');
  assert.equal((await job('scan'))?.state, 'succeeded');
  assert.deepEqual(calls.filter((url) => !url.startsWith(org)), []);
  assert.equal(calls.length, 5);
  assert.deepEqual(sent.map(({ id }) => id).sort(), [
    'AlUmmahNow:v2026.12.12.5', 'AlUmmahNow:v2026.12.13', 'AlUmmahNowTools:v2026.12.12.3', 'AlUmmahNowTools:v2026.12.12.4',
  ]);

  // Known releases are not queued again
  for (const work of sent.splice(0)) assert.equal(await deliver(work), 'ack');
  calls = [];
  await scan();
  assert.deepEqual(sent, []);
  assert.equal(calls.length, 5);
});

test('older device releases come from the feed, page by page, until the history ends', async () => {
  const all = [...Array.from({ length: 27 }, (_, index) => `v1.0.${40 - index}`), 'update-keys'];
  tags = { AlUmmahNowTools: all, AlUmmahNow: Array.from({ length: 12 }, (_, index) => `v2026.12.${30 - index}`) };
  for (let index = 0; index < 4; index++) assert.equal(await scan(), 'ack');
  const { results } = await db.prepare("SELECT source FROM release_notes_jobs WHERE repo = 'AlUmmahNowTools'").all<{ source: string }>();
  const sources = results.map(({ source }) => JSON.parse(source) as { tag: string; previousTag?: string; backfill?: boolean });
  assert.deepEqual(sources.map(({ tag }) => tag).sort(), all.slice(0, -1).sort());
  // Each one knows the release before it, also across pages
  for (const { tag, previousTag } of sources) assert.equal(previousTag, tag === 'v1.0.14' ? undefined : all[all.indexOf(tag) + 1]);
  // Only the feed's own entries may be announced as new
  assert.deepEqual(sources.filter(({ backfill }) => !backfill).map(({ tag }) => tag).sort(), all.slice(0, 10).sort());
  // The Videos history is recorded in release-notes-legacy.ts, so its old bare tags are not looked up
  assert.equal(calls.some((url) => url.startsWith(`${org}/AlUmmahNow/releases.atom?`)), false);
  calls = [];
  await scan();
  assert.equal(calls.some((url) => url.includes('after=')), false, 'a finished history is not read again');
});

test('a history page that repeats the feed ends the history instead of looping', async () => {
  tags = { AlUmmahNowTools: Array.from({ length: 12 }, (_, index) => `v1.0.${40 - index}`) };
  answer = (url) => (url.includes('after=') ? gitHub(url.split('?')[0]) : undefined);
  assert.equal(await scan(), 'ack');
  calls = [];
  assert.equal(await scan(), 'ack');
  assert.equal(calls.some((url) => url.includes('after=')), false);
});

test('a device release is confirmed by its checksums; a bare tag is not indexed', async () => {
  tags = { AlUmmahNowAndroid: ['v2026.12.12', 'v2026.12.11'] };
  answer = (url) => (url.includes('/download/v2026.12.11/') ? new Response(null, { status: 404 }) : undefined);
  await scan();
  for (const work of sent) assert.equal(await deliver(work), 'ack');
  const { results } = await db.prepare('SELECT repo, tag FROM release_notes').all<{ tag: string }>();
  assert.deepEqual(results.map(({ tag }) => tag), ['v2026.12.12']);
});

test('a fresh device release is read again until its verified notes are out', async () => {
  publishedAt = new Date(NOW - 5 * 60_000).toISOString();
  tags = { AlUmmahNowAndroid: ['v2026.12.13'] };
  const summary = async () => (await db.prepare("SELECT json_extract(payload, '$.summary.en') AS en FROM release_notes").first<{ en: string }>())?.en;
  await scan();
  await deliver(sent.splice(0)[0]);
  assert.equal(await summary(), 'Summary not written');
  await scan();
  assert.deepEqual(sent, [], 'not within the same hour');

  mock.timers.setTime(NOW + 3600_000);
  verified = { notes: { en: 'Uploads are faster.', ar: 'الرفع أسرع.' }, platforms: [{ app: 'studio', platform: 'android' }] };
  await scan();
  await deliver(sent.splice(0)[0]);
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM release_notes WHERE json_extract(payload, '$.summary.en') = 'Uploads are faster.'").first<{ n: number }>().then((row) => row?.n), 1);
});

test('a GitHub refusal says how long to wait', async () => {
  const wait = async (headers: Record<string, string>, status = 403) => {
    answer = () => limited(headers, status);
    const error = await releaseText(`${org}/AlUmmahNow/releases.atom`).catch((reason: unknown) => reason);
    assert.ok(error instanceof GitHubLimitError);
    assert.equal(error.message, `GitHub returned HTTP ${status}`);
    return error.retryAfter;
  };
  assert.equal(await wait({ 'Retry-After': '1800' }, 429), 1800);
  assert.equal(await wait({ 'Retry-After': new Date(NOW + 120_000).toUTCString() }), 120);
  assert.equal(await wait({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(NOW / 1000 + 2400) }), 2400);
  assert.equal(await wait({ 'x-ratelimit-remaining': '12', 'x-ratelimit-reset': String(NOW / 1000 + 2400) }), null);
  assert.equal(await wait({}), null);
});

test('a rate limit waits for GitHub instead of using up the retries in minutes', async () => {
  answer = () => limited({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(NOW / 1000 + 3000) });
  assert.deepEqual(await scan(), { delaySeconds: 3000 });
  const waiting = await job('scan');
  assert.equal(waiting?.state, 'retrying');
  assert.equal(waiting?.reason, 'GitHub feed HTTP 403');
  assert.equal(waiting?.retry_at, new Date(NOW + 3000_000).toISOString());
  assert.equal(calls.length, 1, 'the scan stops at the first refusal');

  // The five-minute schedule doesn't start another scan while this one waits
  mock.timers.setTime(NOW + 45 * 60_000);
  await requestReleaseScan(env);
  assert.deepEqual(sent, []);

  // No hint from GitHub: 15 minutes, 30 minutes, then hourly
  answer = () => limited();
  const work = { id: 'scan', revision: waiting!.revision };
  const delays = [];
  for (const attempt of [1, 2, 3, 4]) delays.push(await deliver(work, attempt));
  assert.deepEqual(delays, [900, 1800, 3600, 3600].map((delaySeconds) => ({ delaySeconds })));

  // Any other failure keeps the short backoff
  answer = () => new Response(null, { status: 502 });
  assert.deepEqual(await deliver(work, 1), { delaySeconds: 30 });
});

test('the admin sees the real next retry time', async () => {
  const { Hono } = await import('hono');
  const { default: router } = await import('../src/routers/release-notes.router');
  const app = new Hono<{ Variables: { auth: { userId: string; roles: string[] } } }>();
  app.use('*', async (c, next) => { c.set('auth', { userId: 'test', roles: ['Admin'] }); await next(); });
  app.route('/', router);
  answer = () => limited({ 'Retry-After': '1200' }, 429);
  await scan();
  const response = await app.request('/', {}, { REPORTS_DB: db });
  const { result } = await response.json();
  assert.equal(result.jobs[0].nextRetryAt, new Date(NOW + 1200_000).toISOString());
  assert.equal(result.jobs[0].failureKind, 'rateLimit');
  for (const [reason, kind] of [
    ['assets TypeError', 'upstream'], ['assets AbortError', 'upstream'], ['assets Error', 'upstream'],
    ['validate SyntaxError', 'invalidNotes'], ['db D1Error', 'unknown'], ['db TimeoutError', 'unknown'], ['assets HTTP 429', 'rateLimit'],
  ]) {
    await db.prepare("UPDATE release_notes_jobs SET reason = ? WHERE id = 'scan'").bind(reason).run();
    const reply = await app.request('/', {}, { REPORTS_DB: db });
    assert.equal((await reply.json()).result.jobs[0].failureKind, kind, reason);
  }
});

test('an exhausted job opens an Errors item, and a later success resolves it', async () => {
  const id = 'AlUmmahNowAndroid:v2026.12.12';
  await addJob(id, 'retrying', new Date(NOW).toISOString());
  assert.equal(await deliver({ id, revision: 'legacy' }, 1, `${QUEUE}-dlq`), 'ack');
  assert.equal((await job(id))?.state, 'failed');
  assert.equal(ingested.length, 1);
  await consumeErrorQueue({ queue: 'al-ummah-now-errors', messages: [{ id: '1', body: ingested[0], attempts: 1, ack() {}, retry() { assert.fail('stored'); } }] } as never, env);
  const item = () => db.prepare('SELECT status FROM error_actions WHERE item_key = ?').bind(`release-notes:${id}`).first<{ status: string }>();
  assert.equal((await item())?.status, 'open');

  mock.timers.setTime(NOW + 60_000);
  assert.equal(await retryReleaseJob(env, id), true);
  assert.equal(await deliver(sent.splice(0)[0]), 'ack');
  assert.equal((await job(id))?.state, 'succeeded');
  assert.equal((await item())?.status, 'resolved');
});

test('a scan that gets through picks up releases that failed or were lost hours ago', async () => {
  const ago = (hours: number) => new Date(NOW - hours * 3600_000).toISOString();
  await addJob('AlUmmahNow:v2026.12.04', 'failed', ago(7));
  await addJob('AlUmmahNow:v2026.12.03', 'failed', ago(1));
  await addJob('AlUmmahNow:v2026.12.02', 'queued', ago(2));
  await addJob('AlUmmahNow:v2026.12.01', 'retrying', ago(2), ago(-1));
  answer = () => limited();
  await scan();
  assert.deepEqual(sent, [], 'not while GitHub refuses');
  answer = () => undefined;
  mock.timers.setTime(NOW + 60_000);
  await scan().catch(() => undefined);
  const scanJob = await job('scan');
  assert.equal(await deliver({ id: 'scan', revision: scanJob!.revision }), 'ack');
  assert.deepEqual(sent.map(({ id }) => id).sort(), ['AlUmmahNow:v2026.12.02', 'AlUmmahNow:v2026.12.04']);
});

test('a patch of any size gives its pull requests without failing the job', async () => {
  const mail = (subject: string) => `From 0000\nFrom: A <a@example.com>\nSubject: [PATCH 1/9] ${subject}\n\n---\n`;
  const filler = new TextEncoder().encode(`+${'x'.repeat(99_998)}\n`);
  const patch = (tail: string, size: number) => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(mail('Add duplicate review (#12)') + mail('Show the trash in the admin and keep every\n restored video where it was (#13)'))); },
    pull(controller) {
      if ((size -= filler.length) > 0) return controller.enqueue(filler);
      controller.enqueue(new TextEncoder().encode(mail(tail)));
      controller.close();
    },
  }));
  const id = 'AlUmmahNowAndroid:v2026.12.12';
  const at = new Date(NOW).toISOString();
  await db.prepare("INSERT INTO release_notes_jobs (id, revision, state, source, updated_at) VALUES (?, 'r', 'queued', ?, ?)")
    .bind(id, JSON.stringify({ repo: 'AlUmmahNowAndroid', tag: 'v2026.12.12', previousTag: 'v2026.12.10', body: '', publishedAt: '2026-12-12T00:00:00Z' }), at).run();
  answer = (url) => (url.endsWith('.patch') ? patch('Last change (#14)', 10_000_000) : undefined);
  assert.equal(await deliver({ id, revision: 'r' }), 'ack');
  const row = await db.prepare('SELECT payload FROM release_notes').first<{ payload: string }>();
  assert.deepEqual(JSON.parse(row!.payload).technical.map(({ pr, title }: { pr: number; title: string }) => [pr, title]), [
    [12, 'Add duplicate review'], [13, 'Show the trash in the admin and keep every restored video where it was'], [14, 'Last change'],
  ]);

  // Reading stops at the cap and keeps what was found
  answer = () => patch('Too far (#15)', 3_000_000);
  assert.doesNotMatch(await releaseSubjects(`${org}/x/compare/a...b.patch`, 1_000_000), /#15/);
  answer = () => patch('Too far (#15)', 3_000_000);
  assert.match(await releaseSubjects(`${org}/x/compare/a...b.patch`), /#12[\s\S]*#13[\s\S]*#15/);
});

test('requests to GitHub carry no credentials', async () => {
  let headers: Headers | undefined;
  answer = (_url, init) => { headers = new Headers(init?.headers); return new Response(''); };
  await releaseFetch(`${org}/AlUmmahNow/releases.atom`);
  assert.equal(headers?.get('authorization'), null);
});

test('the DLQ alert reports the classification of each failed attempt', async () => {
  answer = () => limited({}, 429);
  await scan();
  const work = { id: 'scan', revision: (await job('scan'))!.revision };
  answer = () => { throw new TypeError('private fixture detail'); };
  await deliver(work, 2);
  await deliver(work, 1, QUEUE + '-dlq');
  await consumeErrorQueue({ queue: 'al-ummah-now-errors', messages: [{ id: '1', body: ingested[0], attempts: 1, ack() {}, retry() { assert.fail(); } }] } as never, env);
  const action = await db.prepare('SELECT detail FROM error_actions').first<{ detail: string }>();
  assert.match(action!.detail, /1 GitHub feed HTTP 429.*2 GitHub feed TypeError/);
  assert.doesNotMatch(action!.detail, /private fixture detail/);
  assert.equal((await db.prepare('SELECT message FROM error_events').first())?.message, action!.detail);
  const group = await db.prepare('SELECT id FROM error_groups').first<{ id: string }>();
  const plan = await db.prepare('EXPLAIN QUERY PLAN ' + RELEASE_ATTEMPTS_SQL).bind(group!.id, new Date(NOW).toISOString()).all<{ detail: string }>();
  assert.ok(plan.results.some(row => row.detail.includes('idx_error_actions_group')));
  const attempts = await db.prepare(RELEASE_ATTEMPTS_SQL).bind(group!.id, new Date(NOW - 1000).toISOString()).all<{ reason: string }>();
  assert.deepEqual(attempts.results.map(r => safeReleaseReason(r.reason)), ['GitHub feed TypeError', 'GitHub feed HTTP 429']);
  assert.equal(safeReleaseReason('GitHub returned HTTP 502'), 'fetch HTTP 502');
  assert.equal(safeReleaseReason('private fixture detail'), 'unclassified Error');
});

test('asset reads and invalid JSON have distinct safe job reasons', async () => {
  const id = 'AlUmmahNow:v1';
  await addJob(id, 'queued', new Date(NOW).toISOString());
  const work = { id, revision: 'legacy' };
  answer = () => new Response(null, { status: 502 });
  await deliver(work);
  assert.equal((await job(id))?.reason, 'assets HTTP 502');
  answer = () => new Response('private fixture detail');
  await deliver(work, 2);
  assert.equal((await job(id))?.reason, 'validate SyntaxError');
  answer = () => Response.json({});
  await deliver(work, 3);
  assert.equal((await job(id))?.reason, 'validate ZodError');
});

test('a compare gateway failure leaves verified notes and a compare link, with a reason in the job log', async () => {
  tags = { AlUmmahNowAndroid: ['v2', 'v1'] };
  verified = { notes: { en: 'Faster', ar: 'أسرع' }, platforms: [{ app: 'studio', platform: 'android' }] };
  await scan();
  answer = url => url.endsWith('/compare/v1...v2.patch') ? new Response(null, { status: 502 }) : undefined;
  const work = sent.find(item => item.id === 'AlUmmahNowAndroid:v2')!;
  assert.equal(await deliver(work), 'ack');
  const row = await db.prepare("SELECT payload FROM release_notes WHERE tag = 'v2'").first<{ payload: string }>();
  const payload = JSON.parse(row!.payload);
  assert.equal(payload.summary.en, 'Faster');
  assert.deepEqual(payload.technical, []);
  assert.match(payload.compareUrl, /compare\/v1\.\.\.v2$/);
  assert.equal((await job(work.id))?.reason, 'GitHub compare patch HTTP 502 (PR list unavailable)');
});

test('a comparison GitHub is still preparing is asked for again, and never costs the release', async () => {
  const id = 'AlUmmahNowAndroid:v2';
  const compare = (response: () => Response) => { answer = (url) => (url.endsWith('.patch') ? response() : undefined); };
  const notes = () => db.prepare("SELECT payload FROM release_notes WHERE tag = 'v2'").first<{ payload: string }>();
  tags = { AlUmmahNowAndroid: ['v2', 'v1'] };
  verified = { notes: { en: 'Faster', ar: 'أسرع' }, platforms: [{ app: 'studio', platform: 'android' }] };
  await scan();
  const work = sent.find((item) => item.id === id)!;
  const again = () => db.prepare("UPDATE release_notes_jobs SET state = 'queued' WHERE id = ?").bind(id).run();

  // It is ready on the second attempt: the list is complete
  compare(() => new Response('busy', { status: 503, headers: { 'Retry-After': '5' } }));
  assert.deepEqual(await deliver(work, 1), { delaySeconds: 30 });
  assert.equal(await notes(), null);
  compare(() => new Response('Subject: [PATCH] Uploads go on (#7)\n'));
  assert.equal(await deliver(work, 2), 'ack');
  assert.deepEqual(JSON.parse((await notes())!.payload).technical.map(({ pr }: { pr: number }) => pr), [7]);

  // It never comes
  for (const [response, reason] of [
    [() => new Response('busy', { status: 503 }), 'HTTP 503'],
    [() => { throw new DOMException('too slow', 'TimeoutError'); }, 'Error'],
    [() => { throw new Error('Network connection lost.'); }, 'Error'],
  ] as const) {
    await db.prepare('DELETE FROM release_notes').run();
    await again();
    compare(response);
    assert.deepEqual(await deliver(work, 2), { delaySeconds: 60 });
    assert.equal(await deliver(work, 3), 'ack');
    const payload = JSON.parse((await notes())!.payload);
    assert.equal(payload.summary.en, 'Faster');
    assert.deepEqual(payload.technical, []);
    assert.match((await job(id))!.reason!, new RegExp(`^GitHub compare patch (${reason}|TimeoutError) \\(PR list unavailable\\)$`));
  }

  // A limit is waited out at every attempt
  await again();
  compare(() => limited({ 'Retry-After': '7200' }, 429));
  assert.deepEqual(await deliver(work, 4), { delaySeconds: 7200 });
});

test('a required notes service failure still retries and identifies the service', async () => {
  tags = { AlUmmahNowAndroid: ['v1'] };
  await scan();
  env.VIDEOS!.fetch = async () => new Response(null, { status: 502 });
  assert.deepEqual(await deliver(sent[0]), { delaySeconds: 30 });
  assert.equal(safeReleaseReason((await job(sent[0].id))?.reason), 'api-videos notes HTTP 502');
});

/** The database fails these calls (1 = the next one), as Cloudflare's own errors do for a few seconds */
function failDatabase(fails: (call: number) => boolean) {
  const real = env.REPORTS_DB;
  let call = 0;
  const run = <T>(work: () => Promise<T>) => (fails(++call) ? Promise.reject(new Error('D1_ERROR: internal error; reference = abc')) : work());
  const bare = new WeakMap<object, D1PreparedStatement>();
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
    const wrapped = new Proxy(statement, {
      get: (target, key) => {
        const method = (Reflect.get(target, key) as (...args: unknown[]) => unknown).bind(target);
        return key === 'bind' ? (...args: unknown[]) => wrap(target.bind(...args)) : (...args: unknown[]) => run(async () => method(...args));
      },
    });
    bare.set(wrapped, statement);
    return wrapped;
  };
  env.REPORTS_DB = {
    prepare: (sql: string) => wrap(real.prepare(sql)),
    batch: (list: D1PreparedStatement[]) => run(() => real.batch(list.map((item) => bare.get(item) ?? item))),
  } as unknown as D1Database;
  return () => { env.REPORTS_DB = real; };
}

test('a database that is away makes an attempt wait instead of ending the batch', async () => {
  const id = 'AlUmmahNowAndroid:v2026.12.12';
  await addJob(id, 'queued', new Date(NOW).toISOString());
  const warned: unknown[][] = [];
  mock.method(logger, 'warn', (...args: unknown[]) => { warned.push(args); });
  // The first read; and the first write with the record of its failure
  for (const [fails, attempt, delaySeconds] of [[() => true, 1, 30], [(call: number) => call > 1, 2, 60], [() => true, 4, 240]] as const) {
    const back = failDatabase(fails);
    assert.deepEqual(await deliver({ id, revision: 'legacy' }, attempt), { delaySeconds });
    back();
    const last = warned.at(-1)![1] as { job: string; attempt: number; error: string };
    assert.deepEqual([last.job, last.attempt], [id, attempt]);
    assert.match(last.error, /internal error/);
  }
  assert.equal(await deliver({ id, revision: 'legacy' }, 5), 'ack', 'the database is back');
  assert.equal((await job(id))?.state, 'succeeded');
});

test('a GitHub limit is still waited out when its record fails', async () => {
  await requestReleaseScan(env, true);
  const [work] = sent.splice(0);
  answer = () => {
    failDatabase(() => true);
    return limited({ 'Retry-After': '1800' }, 429);
  };
  assert.deepEqual(await deliver(work), { delaySeconds: 1800 });
});

test('a dead letter waits for the database too, and names attempts that could not be recorded', async () => {
  const id = 'AlUmmahNowTools:v2026.12.12';
  await addJob(id, 'queued', new Date(NOW).toISOString());
  await db.prepare('UPDATE release_notes_jobs SET attempt = 0, reason = NULL WHERE id = ?').bind(id).run();
  // An earlier run of this job, long over
  await db.prepare("INSERT INTO release_notes_job_log (job_id, state, attempt, reason, created_at) VALUES (?, 'retrying', 2, 'GitHub feed HTTP 429', ?)").bind(id, '2026-12-01T00:00:00Z').run();
  const back = failDatabase(() => true);
  assert.deepEqual(await deliver({ id, revision: 'legacy' }, 1, `${QUEUE}-dlq`), { delaySeconds: 30 });
  back();
  assert.equal(ingested.length, 0);
  assert.equal(await deliver({ id, revision: 'legacy' }, 2, `${QUEUE}-dlq`), 'ack');
  const failed = await job(id);
  assert.deepEqual([failed?.state, failed?.attempt, failed?.reason], ['failed', 5, 'db Error']);
  assert.equal((ingested[0].events[0] as { message: string }).message, 'Release indexing attempts: 5 db Error');
});

test('the attempts in the code are the ones the queue gives, and dead letters outlast a short outage', () => {
  for (const file of ['wrangler.jsonc', 'wrangler.qa.jsonc']) {
    const lines = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').split('\n').filter((line) => line.includes('{ "queue": "al-ummah-now-release-notes'));
    assert.ok(lines.length >= 2);
    for (const line of lines) assert.match(line, line.includes('"queue": "al-ummah-now-release-notes-dlq') ? /"max_retries": 10\b/ : /"max_retries": 4\b/);
  }
});
