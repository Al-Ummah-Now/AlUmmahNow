/**
 * Checks, after the promote, that Cloudflare has the queue consumers a Worker's wrangler config
 * declares. `wrangler versions upload` leaves consumers alone; the promote's `wrangler triggers
 * deploy` adds the missing ones and sends the config's settings to the present ones. So this only
 * reads a present consumer: its retries, batch size and dead letter queue are printed next to the
 * config's, and a difference fails the run, after every consumer was looked at. A consumer that is
 * still missing is added (without it the Worker never receives the messages).
 *
 *   node --experimental-strip-types scripts/release/queue-consumers.ts --config apps/admin-api/wrangler.jsonc [--env stage] [--dry-run]
 *
 * --env names the config's env block (omit for the top level). Needs
 * CLOUDFLARE_API_TOKEN with Queues:Edit (locally, `wrangler login`).
 * Same file in AlUmmahNow and AlUmmahNowAuth.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { createCfClient, type CfClient } from './cf-api.ts';
import { parseJsonc } from './jsonc.ts';

export interface ConsumerSpec {
	queue: string;
	worker: string;
	settings: { batch_size?: number; max_retries?: number; max_wait_time_ms?: number; retry_delay?: number; max_concurrency?: number };
	dead_letter_queue?: string;
}

interface ConsumerConfig {
	queue: string;
	max_batch_size?: number;
	max_batch_timeout?: number;
	max_retries?: number;
	retry_delay?: number;
	max_concurrency?: number;
	dead_letter_queue?: string;
}
interface Block {
	name?: string;
	queues?: { consumers?: ConsumerConfig[] };
	env?: Record<string, Block>;
}

/** The consumers of the config's top level or of one env block. */
export function consumersOf(config: Block, env?: string): ConsumerSpec[] {
	const block = env ? config.env?.[env] : config;
	if (!block) throw new Error(`No env "${env}" in the config`);
	const worker = block.name ?? config.name;
	if (!worker) throw new Error('The config has no Worker name');
	return (block.queues?.consumers ?? []).map((c) => ({
		queue: c.queue,
		worker,
		dead_letter_queue: c.dead_letter_queue,
		settings: {
			...(c.max_batch_size !== undefined ? { batch_size: c.max_batch_size } : {}),
			...(c.max_retries !== undefined ? { max_retries: c.max_retries } : {}),
			...(c.max_batch_timeout !== undefined ? { max_wait_time_ms: c.max_batch_timeout * 1000 } : {}),
			...(c.retry_delay !== undefined ? { retry_delay: c.retry_delay } : {}),
			...(c.max_concurrency !== undefined ? { max_concurrency: c.max_concurrency } : {}),
		},
	}));
}

interface QueueInfo {
	queue_id: string;
	queue_name: string;
}
interface QueueConsumer {
	script?: string;
	script_name?: string;
	service?: string;
	dead_letter_queue?: string | null;
	settings?: { batch_size?: number; max_retries?: number };
}

/** What a consumer that leaves a setting out gets (Cloudflare Queues' defaults, as wrangler documents them). */
const DEFAULTS = { retries: 3, batch: 10 };

/** The compared settings on one line; a value Cloudflare did not report shows as "?" and never equals the config's. */
const describe = (retries: number | undefined, batch: number | undefined, dlq: string | null | undefined) =>
	`max_retries ${retries ?? '?'}, max_batch_size ${batch ?? '?'}, dead_letter_queue ${dlq || 'none'}`;

/** The config's and the live settings of a consumer. */
export function compareConsumer(spec: ConsumerSpec, live: QueueConsumer): { config: string; live: string; same: boolean } {
	const config = describe(spec.settings.max_retries ?? DEFAULTS.retries, spec.settings.batch_size ?? DEFAULTS.batch, spec.dead_letter_queue);
	const found = describe(live.settings?.max_retries, live.settings?.batch_size, live.dead_letter_queue);
	return { config, live: found, same: config === found };
}

export async function ensureConsumers(cf: CfClient, specs: ConsumerSpec[], dryRun = false): Promise<{ lines: string[]; different: string[] }> {
	const lines: string[] = [];
	const different: string[] = [];
	if (!specs.length) return { lines, different };
	const queues = await cf.request<QueueInfo[]>('GET', '/queues?per_page=1000');
	for (const spec of specs) {
		const queue = queues.find((q) => q.queue_name === spec.queue);
		if (!queue) throw new Error(`Queue ${spec.queue} does not exist (wrangler queues create ${spec.queue})`);
		const consumers = await cf.request<QueueConsumer[]>('GET', `/queues/${queue.queue_id}/consumers`);
		const present = consumers.find((c) => (c.script_name ?? c.script ?? c.service) === spec.worker);
		if (present) {
			const { config, live, same } = compareConsumer(spec, present);
			lines.push(`${same ? 'ok       ' : 'DIFFERS  '}${spec.queue} -> ${spec.worker}`, `           config: ${config}`, `           live:   ${live}`);
			if (!same) different.push(spec.queue);
			continue;
		}
		if (dryRun) {
			lines.push(`missing  ${spec.queue} -> ${spec.worker} (dry run)`);
			continue;
		}
		await cf.request('POST', `/queues/${queue.queue_id}/consumers`, {
			type: 'worker',
			script_name: spec.worker,
			...(spec.dead_letter_queue ? { dead_letter_queue: spec.dead_letter_queue } : {}),
			settings: spec.settings,
		});
		lines.push(`added    ${spec.queue} -> ${spec.worker}`);
	}
	return { lines, different };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	const args = process.argv.slice(2);
	const value = (flag: string) => {
		const i = args.indexOf(flag);
		return i >= 0 ? args[i + 1] : undefined;
	};
	try {
		const configPath = value('--config');
		if (!configPath) throw new Error('--config is required');
		const specs = consumersOf(parseJsonc(readFileSync(configPath, 'utf8')) as Block, value('--env'));
		const { lines, different } = await ensureConsumers(createCfClient(), specs, args.includes('--dry-run'));
		for (const line of lines) console.log(line);
		if (different.length) throw new Error(`the live settings of ${different.join(', ')} differ from ${configPath}, although the promote's \`wrangler triggers deploy\` sends them`);
	} catch (error) {
		console.error(`queue-consumers: ${error instanceof Error ? error.message : String(error)}`);
		process.exit(1);
	}
}
