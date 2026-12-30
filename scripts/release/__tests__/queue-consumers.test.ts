/**
 * The release checks the queue consumers after the promote and adds one that is still missing
 * (auth-moderation-requests on admin-api, docs/admin/AUTH_MODERATION_REQUESTS.md).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compareConsumer, consumersOf, ensureConsumers } from '../queue-consumers.ts';
import { parseJsonc } from '../jsonc.ts';
import type { CfClient } from '../cf-api.ts';

const config = parseJsonc(readFileSync(new URL('../../../apps/admin-api/wrangler.jsonc', import.meta.url), 'utf8')) as never;

describe('queue consumers', () => {
	it('reads admin-api\'s consumers for production (top level) and stage', () => {
		assert.deepEqual(consumersOf(config).map((c) => `${c.queue}->${c.worker}`), [
			'al-ummah-now-contact-mail->al-ummah-admin-api',
			'al-ummah-now-status-notify->al-ummah-admin-api',
			'auth-moderation-requests->al-ummah-admin-api',
			'auth-moderation-requests-dlq->al-ummah-admin-api',
			'al-ummah-now-release-notes->al-ummah-admin-api',
			'al-ummah-now-release-notes-dlq->al-ummah-admin-api',
			'al-ummah-now-jobs->al-ummah-admin-api',
			'al-ummah-now-jobs-dlq->al-ummah-admin-api',
			'al-ummah-now-errors->al-ummah-admin-api',
			'al-ummah-now-errors-dlq->al-ummah-admin-api',
		]);
		assert.deepEqual(consumersOf(config, 'stage').map((c) => `${c.queue}->${c.worker}`), [
			'al-ummah-now-contact-mail-stage->al-ummah-admin-api-stage',
			'al-ummah-now-status-notify-stage->al-ummah-admin-api-stage',
			'auth-moderation-requests-stage->al-ummah-admin-api-stage',
			'auth-moderation-requests-dlq-stage->al-ummah-admin-api-stage',
			'al-ummah-now-release-notes-stage->al-ummah-admin-api-stage',
			'al-ummah-now-release-notes-dlq-stage->al-ummah-admin-api-stage',
			'al-ummah-now-jobs-stage->al-ummah-admin-api-stage',
			'al-ummah-now-jobs-dlq-stage->al-ummah-admin-api-stage',
			'al-ummah-now-errors-stage->al-ummah-admin-api-stage',
			'al-ummah-now-errors-dlq-stage->al-ummah-admin-api-stage',
		]);
		assert.deepEqual(consumersOf(config).find((c) => c.queue === 'auth-moderation-requests'), {
			queue: 'auth-moderation-requests',
			worker: 'al-ummah-admin-api',
			dead_letter_queue: 'auth-moderation-requests-dlq',
			settings: { batch_size: 10, max_retries: 6, max_wait_time_ms: 5000, retry_delay: 30 },
		});
		// The jobs dashboard applies changes in order: one delivery at a time
		assert.equal(consumersOf(config).find((c) => c.queue === 'al-ummah-now-jobs')?.settings.max_concurrency, 1);
	});

	it('adds only missing consumers and fails on a missing queue', async () => {
		const specs = consumersOf(config).filter((c) => c.queue.startsWith('auth-moderation-requests'));
		const posted: string[] = [];
		const cf: CfClient = {
			accountId: 'a',
			async request<T>(method: string, path: string): Promise<T> {
				if (path.startsWith('/queues?')) return [{ queue_id: 'q1', queue_name: 'auth-moderation-requests' }, { queue_id: 'q2', queue_name: 'auth-moderation-requests-dlq' }] as T;
				if (method === 'GET') return (path === '/queues/q1/consumers' ? [{ script_name: 'al-ummah-admin-api', dead_letter_queue: 'auth-moderation-requests-dlq', settings: { batch_size: 10, max_retries: 6 } }] : []) as T;
				posted.push(path);
				return {} as T;
			},
		};
		const { lines, different } = await ensureConsumers(cf, specs);
		assert.deepEqual(lines, [
			'ok       auth-moderation-requests -> al-ummah-admin-api',
			'           config: max_retries 6, max_batch_size 10, dead_letter_queue auth-moderation-requests-dlq',
			'           live:   max_retries 6, max_batch_size 10, dead_letter_queue auth-moderation-requests-dlq',
			'added    auth-moderation-requests-dlq -> al-ummah-admin-api',
		]);
		assert.deepEqual(different, []);
		assert.deepEqual(posted, ['/queues/q2/consumers']);
		const empty = { accountId: 'a', request: async () => [] } as unknown as CfClient;
		await assert.rejects(ensureConsumers(empty, specs), /does not exist/);
	});

	it('prints a present consumer whose live settings differ, changes nothing, and still looks at the rest', async () => {
		const specs = consumersOf(config).filter((c) => c.queue.startsWith('al-ummah-now-release-notes'));
		const methods: string[] = [];
		const cf: CfClient = {
			accountId: 'a',
			async request<T>(method: string, path: string): Promise<T> {
				methods.push(method);
				if (path.startsWith('/queues?')) return specs.map((c) => ({ queue_id: c.queue, queue_name: c.queue })) as T;
				const dlq = path.includes('-dlq/');
				return [{ script: 'al-ummah-admin-api', settings: { batch_size: 1, max_retries: dlq ? 3 : 4 }, ...(dlq ? {} : { dead_letter_queue: 'al-ummah-now-release-notes-dlq' }) }] as T;
			},
		};
		const { lines, different } = await ensureConsumers(cf, specs);
		assert.deepEqual(different, ['al-ummah-now-release-notes-dlq']);
		assert.deepEqual(lines.slice(-3), [
			'DIFFERS  al-ummah-now-release-notes-dlq -> al-ummah-admin-api',
			'           config: max_retries 10, max_batch_size 1, dead_letter_queue none',
			'           live:   max_retries 3, max_batch_size 1, dead_letter_queue none',
		]);
		assert.ok(methods.every((m) => m === 'GET'));
	});

	it('counts a setting left out of the config as the default, and one Cloudflare does not report as different', () => {
		const spec = { queue: 'q', worker: 'w', settings: {} };
		assert.equal(compareConsumer(spec, { settings: { batch_size: 10, max_retries: 3 }, dead_letter_queue: null }).same, true);
		assert.equal(compareConsumer(spec, { settings: { batch_size: 10, max_retries: 3 }, dead_letter_queue: 'x' }).same, false);
		assert.equal(compareConsumer(spec, {}).live, 'max_retries ?, max_batch_size ?, dead_letter_queue none');
		assert.equal(compareConsumer(spec, {}).same, false);
	});
});
