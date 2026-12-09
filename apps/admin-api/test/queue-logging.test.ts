/**
 * #239: Queue.send failures in admin-api must be logged at error level with the message type.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Queue, { MessageType } from '../src/lib/queue';
import { logger } from '../src/lib/logger';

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
