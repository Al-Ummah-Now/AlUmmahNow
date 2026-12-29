/** GitHub's own trouble is waited out when the stack's bundles are downloaded; anything else fails at once. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { githubGet, HttpStatusError, retryAfterMs, RETRY_MS, TRY_MS, type GetDeps } from '../github-get.ts';
import { bundleRelease, download, findBundle } from '../fetch-auth.ts';
import { EMPTY_PAUSES_MS, releasedRefs, resolveSibling } from '../resolve-refs.ts';

const URL_ = 'https://api.github.com/repos/o/r/releases/assets/1';
type Answer = () => Response;
const status = (code: number, headers: Record<string, string> = {}): Answer => () => new Response(code === 204 ? null : 'no', { status: code, headers });
const body = (text: string): Answer => () => new Response(text, { status: 200 });
const down: Answer = () => {
  throw new TypeError('fetch failed');
};
/** A body that is cut off half way. */
const cut: Answer = () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('ha')); c.error(new Error('terminated')); } }), { status: 200 });

/** Answers in turn (the last one from then on), on a clock that moves only when somebody sleeps. */
function fake(...answers: Answer[]) {
  let t = 1_000_000;
  const sleeps: number[] = [];
  const limits: number[] = [];
  const sent: { url: string; headers: Record<string, string> }[] = [];
  const deps: GetDeps = {
    fetch: (async (url: string, init: RequestInit) => {
      sent.push({ url, headers: init.headers as Record<string, string> });
      return answers[Math.min(sent.length, answers.length) - 1]();
    }) as typeof fetch,
    now: () => t,
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
    },
    random: () => 1,
    timeout: (ms) => {
      limits.push(ms);
      return new AbortController().signal;
    },
    log: () => {},
  };
  return { deps, sleeps, limits, sent, pass: (ms: number) => void (t += ms), waited: () => t - 1_000_000 };
}
const get = (deps: GetDeps) => download(URL_, 'tok', deps).then((b) => b.toString());

describe('a download from GitHub', () => {
  for (const [name, trouble] of [['503', status(503)], ['504', status(504)], ['500', status(500)], ['429', status(429)], ['a network error', down], ['a body cut off', cut]] as const) {
    it(`goes on after ${name}`, async () => {
      const f = fake(trouble, trouble, body('bundle'));
      assert.equal(await get(f.deps), 'bundle');
      assert.deepEqual(f.sleeps, [2_000, 4_000]);
      assert.ok(f.sent.every((s) => s.headers.Authorization === 'Bearer tok' && s.headers.Accept === 'application/octet-stream'));
    });
  }

  it('pauses longer each time, half of it random, and stops within three minutes', async () => {
    const f = fake(status(503));
    await assert.rejects(get(f.deps), (e: Error) => e instanceof HttpStatusError && e.status === 503 && /answered 503.*gave up after \d+ tries in \d+ s/.test(e.message));
    assert.deepEqual(f.sleeps.slice(0, 6), [2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
    assert.ok(f.waited() <= RETRY_MS && f.waited() > RETRY_MS - 31_000, String(f.waited()));
    const low = fake(status(503), body('x'));
    low.deps.random = () => 0;
    await get(low.deps);
    assert.deepEqual(low.sleeps, [1_000]);
    await assert.rejects(get(fake(down).deps), /GET .*releases\/assets\/1 failed: fetch failed; gave up after/);
  });

  it('waits what Retry-After asks, and not at all when that is too long', async () => {
    const f = fake(status(429, { 'retry-after': '17' }), status(503, { 'retry-after': '0' }), body('x'));
    assert.equal(await get(f.deps), 'x');
    // A second at least, and up to a second more
    assert.deepEqual(f.sleeps, [18_000, 2_000]);
    const low = fake(status(503, { 'retry-after': '0' }), status(429, { 'retry-after': '17' }), body('x'));
    low.deps.random = () => 0;
    await get(low.deps);
    assert.deepEqual(low.sleeps, [1_000, 17_000]);
    const long = fake(status(429, { 'retry-after': '3600' }), body('x'));
    await assert.rejects(get(long.deps), /answered 429; gave up after 1 try in 0 s \(asked to wait 3600 s\); retry-after: 3600/);
    assert.deepEqual([long.sleeps, long.sent.length], [[], 1]);
    assert.equal(retryAfterMs('Wed, 25 Nov 2026 12:00:30 GMT', Date.parse('2026-11-25T12:00:00Z')), 30_000);
    assert.equal(retryAfterMs('Wed, 25 Nov 2026 11:00:00 GMT', Date.parse('2026-11-25T12:00:00Z')), 0);
    for (const none of [null, '', ' ', 'soon']) assert.equal(retryAfterMs(none, 0), null);
  });

  it('a try ends with the time there is: the last one hangs no longer than what is left', async () => {
    const f = fake(body('x'));
    await get(f.deps);
    assert.deepEqual(f.limits, [TRY_MS]);
    // Every try hangs until it is stopped
    const hang = fake();
    let n = 0;
    hang.deps.fetch = (async () => {
      hang.pass(hang.limits[n++]);
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }) as typeof fetch;
    await assert.rejects(get(hang.deps), /aborted due to timeout; gave up after 2 tries in 180 s/);
    assert.deepEqual(hang.limits, [TRY_MS, RETRY_MS - TRY_MS - 2_000]);
    assert.equal(hang.waited(), RETRY_MS);
  });

  it('any other status fails at once, also between tries', async () => {
    for (const code of [400, 401, 403, 404, 410, 422]) {
      // Requests are left: a 403 is then no rate limit; for the others nothing would make it one
      const f = fake(status(code, code === 403 ? { 'x-ratelimit-remaining': '4000', 'x-ratelimit-reset': '1100' } : { 'retry-after': '1' }), body('x'));
      await assert.rejects(get(f.deps), (e: Error) => e instanceof HttpStatusError && e.status === code);
      assert.deepEqual([f.sent.length, f.sleeps.length], [1, 0], String(code));
    }
    const later = fake(status(503), status(404), body('x'));
    await assert.rejects(get(later.deps), /answered 404 \(try 2\)/);
    assert.equal(later.sent.length, 2);
  });

  it('waits out a 403 that is a rate limit: by Retry-After, by no request left, or by its message', async () => {
    const says = (message: string, headers: Record<string, string> = {}): Answer => () => Response.json({ message }, { status: 403, headers });
    // The clock starts at 1000 s
    for (const [name, answer, pause] of [
      ['Retry-After', status(403, { 'retry-after': '17' }), 18_000],
      ['none left until the reset', status(403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1040' }), 41_000],
      ['none left, no reset', status(403, { 'x-ratelimit-remaining': '0' }), 2_000],
      ['its message', says('You have exceeded a secondary rate limit.'), 2_000],
      ['429, none left until the reset', status(429, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1040' }), 41_000],
    ] as const) {
      const f = fake(answer, body('bundle'));
      assert.equal(await get(f.deps), 'bundle', name);
      assert.deepEqual(f.sleeps, [pause], name);
    }
    const always = fake(says('API rate limit exceeded'));
    await assert.rejects(get(always.deps), /answered 403 \(try \d+\); gave up after \d+ tries in \d+ s; "API rate limit exceeded"/);
    assert.ok(always.waited() <= RETRY_MS && always.sent.length < 12, String(always.sent.length));
    const hour = fake(status(403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '4600' }), body('x'));
    await assert.rejects(get(hour.deps), /answered 403; gave up after 1 try in 0 s \(asked to wait 3600 s\); x-ratelimit-remaining: 0, x-ratelimit-reset: 4600/);
    assert.deepEqual(hour.sleeps, []);
  });

  it('says why GitHub refused, never the token or the rest of the answer', async () => {
    const from = (res: Response, url: string): Answer => () => Object.defineProperty(res, 'url', { value: url });
    const lines: string[] = [];
    const why = async (answer: Answer) => {
      const f = fake(answer);
      f.deps.log = (line) => void lines.push(line);
      const error = await download(URL_, 'ghs_secret', f.deps).then(() => null, (e: Error) => e);
      return error!.message;
    };
    const headers = { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '4000', 'x-github-request-id': 'AB:12', 'set-cookie': 'a=b' };
    assert.equal(
      await why(from(Response.json({ message: 'Resource not accessible\nby ghs_secret', documentation_url: 'https://docs' }, { status: 403, headers }), URL_)),
      `GET ${URL_} answered 403; from api.github.com, x-ratelimit-limit: 5000, x-ratelimit-remaining: 4000, x-github-request-id: AB:12, "Resource not accessible by ***"`,
    );
    const storage = '<?xml version="1.0"?><Error><Code>AuthenticationFailed</Code><Message>sig=abc123</Message></Error>';
    assert.equal(await why(from(new Response(storage, { status: 403 }), 'https://storage.test/x?sig=abc123')), `GET ${URL_} answered 403; from storage.test, "AuthenticationFailed"`);
    assert.equal(await why(() => new Response('<html>sig=abc123', { status: 403 })), `GET ${URL_} answered 403`);
    await why(() => Response.json({ message: 'rate limit for ghs_secret' }, { status: 403 }));
    assert.ok(lines.length > 0 && lines.every((line) => /"rate limit for \*\*\*"; trying again in/.test(line)), lines[0]);
  });

  it('a long or broken answer is no reason to hang or to hide the status', async () => {
    let sent = 0;
    const endless: Answer = () => new Response(new ReadableStream({ pull(c) { sent++; c.enqueue(new Uint8Array(1024).fill(65)); } }), { status: 403 });
    await assert.rejects(get(fake(endless).deps), /answered 403$/);
    assert.ok(sent < 10, String(sent));
    const torn: Answer = () => new Response(new ReadableStream({ start(c) { c.error(new Error('terminated')); } }), { status: 404 });
    await assert.rejects(get(fake(torn).deps), (e: Error) => e instanceof HttpStatusError && e.status === 404);
  });

  it('asks once when it works', async () => {
    const f = fake(body('bundle'));
    assert.equal(await githubGet(URL_, { accept: 'a/b', read: (r) => r.text() }, f.deps), 'bundle');
    assert.deepEqual([f.sent.length, f.sleeps.length, f.sent[0].headers.Authorization], [1, 0, undefined]);
  });
});

describe('finding the bundle', () => {
  it('only a 404 means that there is none: trouble is waited out or is an error, never an older bundle', async () => {
    const ok = JSON.stringify({ assets: [{ name: 'local-stack.tar.gz', url: URL_ }] });
    assert.equal((await bundleRelease('o/r', 'local-stack-x', 'tok', fake(status(503), body(ok)).deps))!.assets[0].url, URL_);
    assert.equal(await bundleRelease('o/r', 'local-stack-x', 'tok', fake(status(404)).deps), null);
    assert.equal(await bundleRelease('o/r', 'local-stack-x', 'tok', fake(status(502), status(404)).deps), null);
    await assert.rejects(bundleRelease('o/r', 'local-stack-x', 'tok', fake(status(403)).deps), /answered 403/);
    await assert.rejects(bundleRelease('o/r', 'local-stack-x', 'tok', fake(status(503)).deps), /answered 503.*gave up/);
  });

  it('and the released commits are read the same way', async () => {
    const runs = JSON.stringify({ workflow_runs: [{ head_sha: 'a'.repeat(40), head_branch: 'main', event: 'push', conclusion: 'success' }] });
    const f = fake(status(504), body(runs));
    assert.deepEqual(await releasedRefs('auth', f.deps), [{ sha: 'a'.repeat(40), ref: 'main' }]);
    assert.equal(f.sleeps.length, 1);
  });

  const sha = (c: string) => c.repeat(40);
  const run = (c: string, branch = 'main') => ({ head_sha: sha(c), head_branch: branch, event: 'push', conclusion: 'success' });
  const list = (...workflow_runs: object[]) => body(JSON.stringify({ workflow_runs }));
  const bundle = body(JSON.stringify({ assets: [{ name: 'local-stack.tar.gz', url: URL_ }] }));

  it('an empty list of releases is GitHub\'s trouble: asked again, then the bundle is found', async () => {
    for (const [name, empty] of [['empty', list()], ['no list at all', body('{}')], ['partial: runs, but no release', list({ ...run('b'), conclusion: 'failure' })]] as const) {
      const f = fake(empty, empty, list(run('a')), bundle);
      assert.equal((await findBundle('auth', { token: 'tok' }, f.deps))!.sha, sha('a'), name);
      assert.deepEqual(f.sleeps, [5_500, 11_000], name);
    }
    assert.deepEqual(await resolveSibling('www', fake(list(), list(run('a', 'v2026.12.29'))).deps), { sha: sha('a'), ref: 'v2026.12.29' });
  });

  it('a list that stays empty: about two minutes, then it says so, never "run the workflow with sha=undefined"', async () => {
    const f = fake(list());
    await assert.rejects(findBundle('auth', {}, f.deps), (e: Error) => /AlUmmahNowAuth: GitHub gave no list of its releases \(asked 6 times/.test(e.message) && !/undefined|by hand/.test(e.message));
    assert.equal(f.sent.length, EMPTY_PAUSES_MS.length + 1);
    assert.ok(f.waited() >= 120_000 && f.waited() <= 140_000, String(f.waited()));
    // Optional (cms, www): the stack runs without it, and the log says why
    const lines: string[] = [];
    const optional = fake(list());
    optional.deps.log = (line) => void lines.push(line);
    assert.equal(await findBundle('cms', { optional: true }, optional.deps), null);
    assert.match(lines.at(-1)!, /AlUmmahNowCMS: GitHub gave no list.*the stack runs without cms/);
  });

  it('released commits without a bundle are a real answer: it fails at once and names the commit', async () => {
    const f = fake(list(run('a'), run('b')), status(404));
    await assert.rejects(findBundle('auth', {}, f.deps), new RegExp(`run its local-stack-bundle workflow by hand with sha=${sha('a')}`));
    assert.deepEqual([f.sent.length, f.sleeps], [3, []]);
    assert.equal(await findBundle('www', { optional: true }, fake(list(run('a', 'v2026.12.29')), status(404)).deps), null);
    // A given commit needs no list
    const given = fake(bundle);
    assert.equal((await findBundle('auth', { sha: sha('c') }, given.deps))!.sha, sha('c'));
    assert.equal(given.sent.length, 1);
  });
});
