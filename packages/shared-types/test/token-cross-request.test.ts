/**
 * prod 2026-12-01 03:25Z, GET /api/channels/access → 401 for a signed-in viewer. api-videos logged
 * "JWT signature validation error: This promise was created by a request that has since ended,
 * so it can never settle": OpenAuth's module-level JWKS fetch was started by another request.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isCrossRequestError, withCrossRequestRetry } from '../src/token-key-refetch.ts';

const CROSS = new Error('This promise was created by a request that has since ended, so it can never settle. With the handle_cross_request_promise_resolution compatibility flag, a promise can only settle in the request that created it');

test('the Workers cross-request errors are recognised, others are not', () => {
  assert.equal(isCrossRequestError(CROSS), true);
  assert.equal(isCrossRequestError(new Error('Cannot perform I/O on behalf of a different request.')), true);
  assert.equal(isCrossRequestError(new Error('Failed to fetch https://auth/.well-known/jwks.json: 503')), false);
  assert.equal(isCrossRequestError(undefined), false);
});

test('a key fetch left by another request: the cache is dropped and the token verifies', async () => {
  let cleared = 0;
  let calls = 0;
  const client = {
    other: () => 'kept',
    verify: async (_s: unknown, token: string) => {
      calls += 1;
      if (cleared === 0) throw CROSS;
      return { subject: { properties: { id: token } } };
    },
  };
  const wrapped = withCrossRequestRetry(client, () => { cleared += 1; });
  assert.deepEqual(await wrapped.verify({}, 'tok'), { subject: { properties: { id: 'tok' } } });
  assert.equal(cleared, 1);
  assert.equal(calls, 2);
  assert.equal(wrapped.other(), 'kept');
});

test('any other failure is thrown as it was, without a second try', async () => {
  let calls = 0;
  const wrapped = withCrossRequestRetry({ verify: async () => { calls += 1; throw new Error('Failed to fetch jwks: 503'); } }, () => assert.fail('no clear'));
  await assert.rejects(wrapped.verify({}, 't'), /503/);
  assert.equal(calls, 1);
});

test('a result is returned unchanged, an err included', async () => {
  const err = { err: new Error('invalid') };
  assert.equal(await withCrossRequestRetry({ verify: async () => err }, () => undefined).verify({}, 't'), err);
});
