/**
 * Child process of analytics-lake-rebuild.spec.ts ("stays under the memory ceiling"): runs one
 * shard at its worst case (SHARD_KEYS_MAX entries of the heaviest kind) through aggregation with
 * checkpoints and resumes, then the publish merge, under the heap limit the parent sets. The lake
 * lives on disk so only the rebuild's own memory counts.
 *
 * Memory is measured as what is still in use after a full garbage collection, over what the process
 * used before the rebuild: the heap as it stands also counts whatever garbage has not been
 * collected yet. The shard is aggregated twice: once at its own pace, collecting only between
 * deliveries (a collection at every read and write slows a delivery enough to hide what it leaves
 * behind), then collecting at every read and write.
 * Prints one JSON line: { live, carried, rows, deliveries, entries } (bytes):
 *   live     the most the rebuild held at any read or write
 *   carried  the most still held right after a delivery returned; the next one loads its own copy
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync, existsSync, createReadStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { LAKE_SCHEMA_VERSION, LAKE_SHARDS, compactShardPrefix, lakeShardOf, lakeViewerShardOf, putLakeObject, viewerShardPrefix, type LakeBucket, type LakeEvent } from '@al-ummah/shared-types/analytics-lake';
import { aggregateShardStep, mergePage, COMPACT_PART_EVENTS, LAKE_STATE_PREFIX, SHARD_KEYS_MAX, STEP_BYTES, type ShardFinal } from '../src/lib/analytics/lake-rebuild';

class DiskBucket implements LakeBucket {
	/** Called at every read and write */
	onUse: () => void = () => undefined;
	constructor(readonly dir: string) {}
	private file(key: string) {
		return join(this.dir, encodeURIComponent(key));
	}
	async put(key: string, value: string | ArrayBuffer | ArrayBufferView, options: { onlyIf?: { etagDoesNotMatch?: string } } = {}) {
		this.onUse();
		const file = this.file(key);
		if (options.onlyIf?.etagDoesNotMatch === '*' && existsSync(file)) return null;
		writeFileSync(file, typeof value === 'string' ? value : value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
		return {};
	}
	async get(key: string) {
		this.onUse();
		const file = this.file(key);
		if (!existsSync(file)) return null;
		return {
			arrayBuffer: async () => {
				const bytes = readFileSync(file);
				return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
			},
			text: async () => readFileSync(file, 'utf8'),
			// Opened only when read, like an R2 body
			get body() {
				return Readable.toWeb(createReadStream(file)) as unknown as ReadableStream<Uint8Array>;
			},
		};
	}
	async list(options: { prefix?: string; cursor?: string; startAfter?: string; limit?: number } = {}) {
		const all = readdirSync(this.dir)
			.map((f) => decodeURIComponent(f))
			.filter((k) => k.startsWith(options.prefix ?? '') && (!options.startAfter || k > options.startAfter))
			.sort();
		const start = Number(options.cursor ?? 0);
		const limit = options.limit ?? 1000;
		const truncated = start + limit < all.length;
		return { objects: all.slice(start, start + limit).map((key) => ({ key })), truncated, ...(truncated ? { cursor: String(start + limit) } : {}) };
	}
	async delete(keys: string | string[]) {
		for (const key of Array.isArray(keys) ? keys : [keys]) if (existsSync(this.file(key))) unlinkSync(this.file(key));
	}
}

const NOW = Date.parse('2026-12-03T14:25:00Z');
const DAY = '2026-12-03';
const HOUR = String(Date.parse('2026-12-03T10:00:00Z')).padStart(13, '0');
const mode = process.argv[2] === 'events' ? 'events' : 'pairs';

const hex = (n: number) => randomBytes(n / 2).toString('hex');
/** A 21-character id, the length of the site's video ids. */
const id21 = (prefix: string, i: number) => `${prefix}${i.toString(36).padStart(20, '0')}`;

async function main() {
	const dir = mkdtempSync(join(tmpdir(), 'lake-ceiling-'));
	const bucket = new DiskBucket(dir);
	const inUse = () => {
		(globalThis as unknown as { gc(): void }).gc();
		const { heapUsed, external } = process.memoryUsage();
		return heapUsed + external;
	};
	try {
		// The worst case of each kind, all in shard 0:
		//  pairs:  SHARD_KEYS_MAX viewer pairs, each of a different video (a Set per video: the heaviest entry)
		//  events: SHARD_KEYS_MAX / 5 views, each of a different video and channel with watch time (1 id + 4 totals)
		const target = mode === 'pairs' ? SHARD_KEYS_MAX - 10 : Math.floor((SHARD_KEYS_MAX - 10) / 5);
		let part: LakeEvent[] = [];
		let parts = 0;
		let made = 0;
		const flush = async () => {
			if (!part.length) return;
			const prefix = mode === 'pairs' ? viewerShardPrefix(DAY, 0) : compactShardPrefix(DAY, 0);
			await putLakeObject(bucket, `${prefix}${HOUR}-${String(parts).padStart(16, '0')}-0.ndjson.gz`, part, { createOnly: true });
			parts++;
			part = [];
		};
		while (made < target) {
			if (mode === 'pairs') {
				const viewer = hex(32);
				if (lakeViewerShardOf(viewer) !== 0) continue;
				part.push({ v: LAKE_SCHEMA_VERSION, day: DAY, video_id: id21('v', made), viewer_key: viewer } as unknown as LakeEvent);
			} else {
				const eventId = `${hex(32)}:0`;
				if (lakeShardOf({ event_id: eventId }) !== 0) continue;
				part.push({ v: LAKE_SCHEMA_VERSION, event_id: eventId, type: 'view', day: DAY, ts: '', received_at: '', video_id: id21('v', made), channel_id: id21('c', made), watch_s: 30, traffic: 'unknown', autoplay: false, rank_ok: false } as LakeEvent);
			}
			made++;
			if (part.length >= COMPACT_PART_EVENTS) await flush();
		}
		await flush();
		// The buffers of the parts just written are let go a little after the first collection
		for (let i = 0; i < 5; i++) {
			inUse();
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		const before = inUse();
		let live = 0;
		let carried = 0;
		const sample = () => {
			live = Math.max(live, inUse() - before);
		};

		// Aggregation in small deliveries: every one saves the whole working set and the next loads it
		const aggregate = async (run: number, lines: number, delivered: () => void) => {
			for (let deliveries = 1; ; deliveries++) {
				const step = await aggregateShardStep(bucket, run, DAY, 0, { lists: 100, reads: 200, lines, bytes: STEP_BYTES }, deliveries > 1, mode === 'events');
				delivered();
				if (step.done) return deliveries;
			}
		};
		// 15,000 lines stop it inside a part, whose streams are then still closing
		await aggregate(NOW - 1, 15_000, () => {
			carried = Math.max(carried, inUse() - before);
		});
		bucket.onUse = sample;
		const deliveries = await aggregate(NOW, 40_000, sample);
		for (let shard = 1; shard < LAKE_SHARDS; shard++) await aggregateShardStep(bucket, NOW, DAY, shard, { lists: 100, reads: 200, lines: 40_000, bytes: STEP_BYTES }, false, mode === 'events');

		// The publish merge, page by page
		const finals: ShardFinal[] = [];
		for (let shard = 0; shard < LAKE_SHARDS; shard++) {
			const object = await bucket.get(`${LAKE_STATE_PREFIX}run=${NOW}/day=${DAY}/shard=${shard}/final/index.json`);
			finals.push(JSON.parse(await object!.text()) as ShardFinal);
		}
		let rows = 0;
		for (const kind of ['totals', 'viewers'] as const) {
			let after: [string, string, string] | null = null;
			for (;;) {
				const page = await mergePage(bucket, NOW, DAY, finals, kind, after);
				rows += page.rows.length;
				sample();
				if (!page.more) break;
				after = page.end;
			}
		}
		process.stdout.write(`${JSON.stringify({ live, carried, rows, deliveries, entries: mode === 'pairs' ? target : target * 5 })}\n`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

main().catch((error) => {
	process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
	process.exit(1);
});
