/**
 * #239: Queue.send failures must be logged at error level with the message type.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Queue, { MessageType, queueChannelSectionEvent } from '../src/lib/queue';
import { logger } from '../src/lib/logger';

describe('Queue failure logging (#239)', () => {
	it('Queue.send logs at error level with messageType and messageTypeName on failure', async (t) => {
		const calls: unknown[][] = [];
		t.mock.method(logger, 'error', (...args: unknown[]) => { calls.push(args); });

		const failingQueue = { send: async () => { throw new Error('queue overloaded'); } };
		await new Queue(failingQueue).send(MessageType.CommunityPostLiked, { videoId: 'v1' });

		assert.equal(calls.length, 1);
		assert.deepEqual(calls[0][1], {
			messageType: MessageType.CommunityPostLiked,
			messageTypeName: 'CommunityPostLiked',
			error: 'queue overloaded',
		});
	});

	it('Queue.sendMessage logs at error level with messageType and messageTypeName on failure', async (t) => {
		const calls: unknown[][] = [];
		t.mock.method(logger, 'error', (...args: unknown[]) => { calls.push(args); });

		const failingQueue = { send: async () => { throw new Error('queue unreachable'); } };
		await new Queue(failingQueue).sendMessage({
			id: 'm1',
			type: MessageType.Subscribe,
			payload: { channelId: 'c1' },
			timestamp: Date.now(),
		});

		assert.equal(calls.length, 1);
		assert.deepEqual(calls[0][1], {
			messageType: MessageType.Subscribe,
			messageTypeName: 'Subscribe',
			error: 'queue unreachable',
		});
	});

	it('Queue.sendBatch logs at error level with distinct messageTypes and count on failure', async (t) => {
		const calls: unknown[][] = [];
		t.mock.method(logger, 'error', (...args: unknown[]) => { calls.push(args); });

		const failingQueue = { sendBatch: async () => { throw new Error('batch rejected'); } };
		await new Queue(failingQueue).sendBatch([
			{ id: '1', type: MessageType.VideoView, payload: {}, timestamp: 1 },
			{ id: '2', type: MessageType.CommunityPostLiked, payload: {}, timestamp: 2 },
			{ id: '3', type: MessageType.VideoView, payload: {}, timestamp: 3 },
		]);

		assert.equal(calls.length, 1);
		assert.deepEqual(calls[0][1], {
			count: 3,
			messageTypes: ['VideoView', 'CommunityPostLiked'],
			error: 'batch rejected',
		});
	});

	it('Queue.send warns with messageType and messageTypeName when the binding is absent', async (t) => {
		const calls: unknown[][] = [];
		t.mock.method(logger, 'warn', (...args: unknown[]) => { calls.push(args); });

		await new Queue(undefined).send(MessageType.CommunityPostLiked, { videoId: 'v1' });

		assert.equal(calls.length, 1);
		assert.deepEqual(calls[0][1], {
			messageType: MessageType.CommunityPostLiked,
			messageTypeName: 'CommunityPostLiked',
		});
	});

	it('queueChannelSectionEvent logs at error level with messageType and messageTypeName on failure', async (t) => {
		const calls: unknown[][] = [];
		t.mock.method(logger, 'error', (...args: unknown[]) => { calls.push(args); });

		const failingQueue = { send: async () => { throw new Error('send failed'); } };
		await queueChannelSectionEvent(failingQueue, MessageType.ChannelSectionCreate, { sectionId: 's1' });

		assert.equal(calls.length, 1);
		assert.deepEqual(calls[0][1], {
			messageType: MessageType.ChannelSectionCreate,
			messageTypeName: 'ChannelSectionCreate',
			error: 'send failed',
		});
	});
});
