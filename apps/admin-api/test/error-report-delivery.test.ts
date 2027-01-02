/** A report or a flag for an admin reaches admin-api although one request on the way is lost, and a lost one is logged. */
import { afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { reportNeedsAction, type ErrorReporterEnv } from '@al-ummah/shared-types';

const ENV: ErrorReporterEnv = { ERRORS_INGEST_URL: 'https://admin.example.test/internal/errors', INTERNAL_API_KEY: 'key' };
const accepted = () => new Response('{}', { status: 202 });
const dropped = () => { throw new TypeError('fetch failed'); };

let logged: unknown[][];
beforeEach(() => {
  logged = [];
  mock.timers.enable({ apis: ['setTimeout'] });
  // Only the reporter's own lines: Node 22 warns through console.error that MockTimers is experimental
  mock.method(console, 'error', (...args: unknown[]) => { if (String(args[0]).startsWith('[Errors]')) logged.push(args); });
});
afterEach(() => { mock.timers.reset(); mock.restoreAll(); });

/** Flags one item; each request gets the next answer. Returns what was sent once the background work is over. */
async function flag(answers: Array<() => Response>, env: ErrorReporterEnv = ENV) {
  const sent: string[] = [];
  let work: Promise<unknown> | undefined;
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    sent.push(String(init?.body));
    return (answers[sent.length - 1] ?? accepted)();
  }) as typeof fetch;
  reportNeedsAction('api-videos', env, { waitUntil: (p) => { work = p; } }, { key: 'video:1', source: 'processing', title: 'Retry limit reached' }, fetchImpl);
  let over = false;
  void work?.then(() => { over = true; });
  let waited = 0;
  while (!over && waited < 60_000) {
    await new Promise((resolve) => setImmediate(resolve));
    if (!over) { mock.timers.tick(500); waited += 500; }
  }
  assert.ok(over, 'the background work ends');
  return { sent, waited };
}

test('an accepted flag is sent once', async () => {
  const { sent } = await flag([accepted]);
  assert.equal(sent.length, 1);
  assert.equal(JSON.parse(sent[0]!).events[0].action.key, 'video:1');
  assert.deepEqual(logged, []);
});

for (const [name, lost] of [['a dropped connection', dropped], ['a 503', () => new Response('', { status: 503 })], ['a 429', () => new Response('', { status: 429 })]] as const) {
  test(`${name}: the same flag is sent again`, async () => {
    const { sent } = await flag([lost, accepted]);
    assert.equal(sent.length, 2);
    assert.equal(sent[1], sent[0]);
    assert.deepEqual(logged, []);
  });
}

test('a key that cannot be read for a moment does not lose the flag', async () => {
  let reads = 0;
  const key = { get: async () => { if (++reads === 1) throw new Error('store busy'); return 'key'; } };
  const { sent } = await flag([accepted], { ...ENV, INTERNAL_API_KEY: key });
  assert.equal(sent.length, 1);
  assert.deepEqual(logged, []);
});

test('given up after three tries, and logged with the flag it lost', async () => {
  const { sent, waited } = await flag([dropped, dropped, dropped]);
  assert.equal(sent.length, 3);
  assert.ok(waited <= 6000, `waits ${waited} ms`);
  assert.equal(logged.length, 1);
  assert.match(JSON.stringify(logged), /"flags":\["video:1"\]/);
});

test('a refused report is not sent again, and is logged', async () => {
  const { sent } = await flag([() => new Response('', { status: 401 })]);
  assert.equal(sent.length, 1);
  assert.match(JSON.stringify(logged), /HTTP 401/);
});

test('an app without reporting set up sends and logs nothing', async () => {
  const { sent } = await flag([], { ERRORS_INGEST_URL: ENV.ERRORS_INGEST_URL });
  assert.equal(sent.length, 0);
  assert.deepEqual(logged, []);
});
