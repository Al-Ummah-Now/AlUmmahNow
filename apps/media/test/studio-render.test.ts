import assert from 'node:assert/strict';
import test from 'node:test';
import { STUDIO_EXPORT_LINE, STUDIO_EXPORT_ORDER, studioExportFailureKey, studioExportReplacedKey, studioNewestExportKey, studioExportHeartbeatKey, studioExportSpecKey, type StudioRenderJob } from '@al-ummah/shared-types';
import type { Env } from '../src/env';
import { handleStudioRender, MAX_STUDIO_RENDER_STARTS, studioRenderDecision } from '../src/studio-render';

test('live polls spend no starts and idle containers stop restarting once the durable count is exhausted', () => {
	assert.equal(studioRenderDecision('idle', 0), 'start');
	assert.equal(studioRenderDecision('failed', 1), 'reset');
	for (let starts = 1; starts < MAX_STUDIO_RENDER_STARTS; starts++) {
		assert.equal(studioRenderDecision('idle', starts), 'start');
	}
	assert.equal(studioRenderDecision('running', MAX_STUDIO_RENDER_STARTS), 'running');
	assert.equal(studioRenderDecision('ready', MAX_STUDIO_RENDER_STARTS), 'ready');
	assert.equal(studioRenderDecision('idle', MAX_STUDIO_RENDER_STARTS), 'failed');
	assert.equal(studioRenderDecision('failed', MAX_STUDIO_RENDER_STARTS), 'failed');
});

for (const outcome of ['failed', 'capacity_gave_up']) test(`a render that ended as ${outcome} is marked failed on a fresh queue delivery`, async () => {
	const body: StudioRenderJob = { kind: 'studio_export', videoId: 'video', exportId: crypto.randomUUID(), runId: crypto.randomUUID() };
	let acked = 0;
	let rendered = 0;
	let released = 0;
	const writes: string[] = [];
	const message = { body, attempts: 1, ack() { acked++; }, retry() { assert.fail('exhausted render retried'); } } as unknown as Message<StudioRenderJob>;
	const slots = { async acquire() { return { granted: true }; }, async release() { released++; } };
	const env = {
		MEDIA_PRIVATE: {
			async head() { return null; },
			async get(key: string) {
				assert.equal(key, studioExportSpecKey(body.videoId, body.exportId));
				return { async json() { return { runId: body.runId }; } };
			},
			async put(key: string) { writes.push(key); },
		},
		TRANSCODE_SLOTS: { idFromName: (name: string) => name, get: () => slots },
		TRANSCODER: {
			idFromName: (name: string) => name,
			get: () => ({ async renderStudioExport() { rendered++; return outcome; } }),
		},
	} as unknown as Env;
	await handleStudioRender(message, env);
	assert.equal(acked, 1);
	assert.equal(rendered, 1);
	assert.equal(released, 1);
	assert.deepEqual(writes, [studioExportHeartbeatKey(body.videoId, body.exportId, body.runId), studioExportFailureKey(body.videoId, body.exportId, body.runId)]);
});

test('a current poll heartbeats before waiting for a slot or running and stops the superseded container', async () => {
	const body: StudioRenderJob = { kind: 'studio_export', videoId: 'video', exportId: crypto.randomUUID(), runId: crypto.randomUUID() };
	const previous = crypto.randomUUID();
	const events: string[] = [];
	let granted = false;
	let current = body.runId;
	let supersedes: string[] | undefined = [previous];
	const msg = { body, attempts: 1, ack() { events.push('ack'); }, retry() { assert.fail('unexpected retry'); } } as unknown as Message<StudioRenderJob>;
	const slots = { async acquire() { events.push('acquire'); return { granted }; }, async release() { events.push('release'); } };
	const env = {
		MEDIA_PRIVATE: {
			async head() { return null; },
			async get() { return { etag: 'claim', async json() { return { runId: current, supersedes }; } }; },
			async put(key: string, bodyText: string, options?: { onlyIf: { etagMatches: string } }) {
				if (key === studioExportSpecKey(body.videoId, body.exportId)) {
					assert.equal(options?.onlyIf.etagMatches, 'claim');
					supersedes = JSON.parse(bodyText).supersedes;
					assert.equal(supersedes, undefined);
					events.push('clear previous');
				} else {
					assert.equal(key, studioExportHeartbeatKey(body.videoId, body.exportId, body.runId));
					events.push('heartbeat');
				}
				return {};
			},
		},
		TRANSCODE_QUEUE: { async send() { events.push('poll'); } },
		TRANSCODE_SLOTS: { idFromName: (name: string) => name, get: () => slots },
		TRANSCODER: { idFromName: (name: string) => name, get: (name: string) => ({
			async cancelStudioExport() { events.push(name.endsWith(previous) ? 'stop previous' : 'stop current'); },
			async renderStudioExport() { events.push('render'); return 'running'; },
		}) },
	} as unknown as Env;
	await handleStudioRender(msg, env);
	assert.deepEqual(events.splice(0), ['heartbeat', 'stop previous', 'release', 'clear previous', 'acquire', 'poll', 'ack']);
	granted = true;
	await handleStudioRender(msg, env);
	assert.deepEqual(events.splice(0), ['heartbeat', 'acquire', 'render', 'poll', 'ack']);
	current = crypto.randomUUID();
	await handleStudioRender(msg, env);
	assert.deepEqual(events, ['stop current', 'release', 'ack']);
});

test('capacity_full from renderStudioExport postpones via TRANSCODE_QUEUE without burning retries or failing', async () => {
	const body: StudioRenderJob = { kind: 'studio_export', videoId: 'video', exportId: crypto.randomUUID(), runId: crypto.randomUUID() };
	const events: string[] = [];
	const msg = {
		body,
		attempts: 4,
		ack() { events.push('ack'); },
		retry() { assert.fail('capacity_full should requeue via TRANSCODE_QUEUE, not msg.retry'); },
	} as unknown as Message<StudioRenderJob>;
	const env = {
		MEDIA_PRIVATE: {
			async head() { return null; },
			async get() { return { etag: 'claim', async json() { return { runId: body.runId }; } }; },
			async put(key: string) { events.push(`put:${key.includes('failed') ? 'failed' : 'heartbeat'}`); },
		},
		TRANSCODE_QUEUE: { async send() { events.push('requeue'); } },
		TRANSCODE_SLOTS: { idFromName: (name: string) => name, get: () => ({ async acquire() { return { granted: true }; }, async release() { events.push('release'); } }) },
		TRANSCODER: {
			idFromName: (name: string) => name,
			get: () => ({ async renderStudioExport() { events.push('render'); return 'capacity_full'; } }),
		},
	} as unknown as Env;
	await handleStudioRender(msg, env);
	assert.deepEqual(events, ['put:heartbeat', 'render', 'requeue', 'ack']);
});

for (const [name, newest, reason] of [
	['waits in line', 200, 'line_full'],
	['is not replaced by an earlier version, though that one was noted last', 100, 'line_full'],
	['gives way to a newer version', 300, 'replaced'],
] as const) test(`an export of a channel ${name}`, async () => {
	const body: StudioRenderJob = { kind: 'studio_export', videoId: 'video', exportId: crypto.randomUUID(), runId: crypto.randomUUID() };
	const newer = newest === 200 ? body.exportId : crypto.randomUUID();
	const events: string[] = [];
	const writes = new Map<string, string>();
	const msg = { body, attempts: 1, ack() { events.push('ack'); }, retry() { assert.fail('unexpected retry'); } } as unknown as Message<StudioRenderJob>;
	let line: unknown;
	const env = {
		MEDIA_PRIVATE: {
			async head() { return null; },
			async get(key: string) {
				if (key === studioNewestExportKey(body.videoId)) return { async json() { return { exportId: newer, order: newest }; } };
				return { etag: 'claim', customMetadata: { [STUDIO_EXPORT_LINE]: 'ch1', [STUDIO_EXPORT_ORDER]: '200' }, async json() { return { runId: body.runId }; } };
			},
			async put(key: string, value: string) { writes.set(key, value); return {}; },
		},
		TRANSCODE_QUEUE: { async send() { events.push('poll'); } },
		TRANSCODE_SLOTS: { idFromName: (n: string) => n, get: () => ({ async acquire(...args: unknown[]) { line = args[3]; return { granted: false, reason, ahead: 0 }; } }) },
		TRANSCODER: { idFromName: (n: string) => n, get: () => ({ async cancelStudioExport() { events.push('stop'); }, async renderStudioExport() { assert.fail('rendered'); } }) },
	} as unknown as Env;
	await handleStudioRender(msg, env);
	assert.deepEqual(line, { key: 'studio:ch1', max: 3, replaced: reason === 'replaced' });
	assert.deepEqual(events, reason === 'replaced' ? ['stop', 'ack'] : ['poll', 'ack']);
	assert.equal(writes.get(studioExportReplacedKey(body.videoId, body.exportId)), reason === 'replaced' ? JSON.stringify({ by: newer }) : undefined);
	assert.equal(writes.has(studioExportFailureKey(body.videoId, body.exportId, body.runId)), false, 'never a failure');
});
