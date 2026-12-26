/** When the admin player gives up on a copy: only after a while in which nothing at all arrived. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { failureOf, mainFailure, watchFor } from '../src/lib/player-watch';

const S = 1000;
const waits = (mark: string) => ({ wanting: true, mark });

describe('the wait for a copy', () => {
  it('ends when nothing arrives', () => {
    const over = watchFor(15 * S);
    for (let s = 0; s < 15; s++) assert.equal(over(s * S, waits('0')), false, `${s} s`);
    assert.equal(over(15 * S, waits('0')), true);
  });

  it('never ends while data still arrives, however slowly', () => {
    const over = watchFor(15 * S);
    for (let s = 0; s < 600; s++) assert.equal(over(s * S, waits(String(Math.floor(s / 10)))), false, `${s} s`);
  });

  it('does not run while the player wants nothing: paused, or playing on', () => {
    const over = watchFor(15 * S);
    for (let s = 0; s < 100; s++) assert.equal(over(s * S, { wanting: false, mark: '0' }), false);
    assert.equal(over(101 * S, waits('0')), false);
    assert.equal(over(114 * S, waits('0')), true);
  });
});

describe('what went wrong', () => {
  it('is read from the answer of the server', () => {
    assert.deepEqual([403, 410, 401, 404, 500, null].map((code) => failureOf(code, false, true)), ['expired', 'expired', 'expired', 'missing', 'other', 'other']);
    assert.equal(failureOf(null, true, true), 'slow');
    assert.equal(failureOf(403, true, false), 'offline');
  });

  it('is said once for all copies: what a person can act on first', () => {
    assert.equal(mainFailure(['missing', 'expired']), 'expired');
    assert.equal(mainFailure(['missing', 'slow']), 'slow');
    assert.equal(mainFailure([]), 'other');
  });
});
