/**
 * #239: Queue.send failures in admin-api must be logged at error level with the message type.
 */
import { describe, it, test } from 'node:test';
import assert from 'node:assert/strict';
import Queue, { MessageType } from '../src/lib/queue';
import { logger } from '../src/lib/logger';
import { withBatchFailureLog } from '../src/lib/queue-failure';

describe('admin-api Queue failure logging (#239)', () => {
  it('Queue.send logs at error level with messageType and messageTypeName on failure', async (t) => {
    const calls: unknown[][] = [];
    t.mock.method(logger, 'error', (...args: unknown[]) => { calls.push(args); });

    const failingQueue = { send: async () => { throw new Error('queue overloaded'); } };
    await new Queue(failingQueue).send(MessageType.SearchIndexSync, { videoId: 'v1' });

    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0][1], {
      messageType: MessageType.SearchIndexSync,
      messageTypeName: 'SearchIndexSync',
      error: 'queue overloaded',
    });
  });

  it('Queue.send warns with messageType and messageTypeName when the binding is absent', async (t) => {
    const calls: unknown[][] = [];
    t.mock.method(logger, 'warn', (...args: unknown[]) => { calls.push(args); });

    await new Queue(undefined).send(MessageType.SearchIndexSync, { videoId: 'v1' });

    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0][1], {
      messageType: MessageType.SearchIndexSync,
      messageTypeName: 'SearchIndexSync',
    });
  });

  it('Queue.sendMessage logs at error level with messageType and messageTypeName on failure', async (t) => {
    const calls: unknown[][] = [];
    t.mock.method(logger, 'error', (...args: unknown[]) => { calls.push(args); });

    const failingQueue = { send: async () => { throw new Error('queue down'); } };
    await new Queue(failingQueue).sendMessage({
      id: 'm1',
      type: MessageType.ReportResolve,
      payload: { reportId: 'r1' },
      timestamp: Date.now(),
    });

    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0][1], {
      messageType: MessageType.ReportResolve,
      messageTypeName: 'ReportResolve',
      error: 'queue down',
    });
  });
});

test('a batch its consumer throws on leaves a line with the reason, and is still thrown', async (t) => {
  const calls: unknown[][] = [];
  t.mock.method(logger, 'error', (...args: unknown[]) => { calls.push(args); });
  const batch = { queue: 'al-ummah-now-contact-mail', messages: [{ attempts: 1 }, { attempts: 3 }] };
  const error = new Error('D1_ERROR: internal error');
  await assert.rejects(withBatchFailureLog(batch, async () => { throw error; }), error);
  assert.deepEqual(calls[0][1], { queue: 'al-ummah-now-contact-mail', messages: 2, attempts: 3, error });
  assert.equal(await withBatchFailureLog(batch, async () => 'done'), 'done');
  assert.equal(calls.length, 1);
});
