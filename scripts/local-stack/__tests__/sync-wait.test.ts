import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { waitForChange } from '../sync-wait.ts';

const wait = Atomics.wait;

/** A thread that notifies `late` ms after it starts without storing anything, then stores 1 and notifies after `real` ms. */
async function notifier(late: number, real: number) {
  const handle = new Int32Array(new SharedArrayBuffer(8));
  const worker = new Worker(
    `const { workerData: { handle, late, real } } = require('node:worker_threads');
     const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
     Atomics.store(handle, 1, 1); Atomics.notify(handle, 1);
     sleep(late); Atomics.notify(handle, 0);
     sleep(real - late); Atomics.store(handle, 0, 1); Atomics.notify(handle, 0);`,
    { eval: true, workerData: { handle, late, real } },
  );
  wait(handle, 1, 0, 10_000);
  return { handle, done: () => worker.terminate() };
}

test('a late notify of the call before does not end the wait: it ends when the value changes', async () => {
  // As miniflare waits today: the late notify ends it, and the reply is not there yet
  const before = await notifier(200, 600);
  assert.equal(wait(before.handle, 0, 0), 'ok');
  assert.equal(Atomics.load(before.handle, 0), 0);
  await before.done();

  const after = await notifier(200, 600);
  assert.equal(waitForChange(wait)(after.handle, 0, 0), 'ok');
  assert.equal(Atomics.load(after.handle, 0), 1);
  await after.done();
});

test('a changed value and a time limit answer as before', () => {
  const handle = new Int32Array(new SharedArrayBuffer(4));
  assert.equal(waitForChange(wait)(handle, 0, 1), 'not-equal');
  assert.equal(waitForChange(wait)(handle, 0, 0, 5), 'timed-out');
});
