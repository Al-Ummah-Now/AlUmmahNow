/**
 * Writes lake events to R2 (owner decision 2026-12-03 "Lake plan"; wiki AUN-ANALYTICS-LAKE).
 *
 * One object per queue batch: gzip NDJSON, one event per line, under the hour the processor
 * received it:
 *
 *   events/v1/dt=YYYY-MM-DD/hr=HH/<epoch ms, 13 digits>-<uuid>.ndjson.gz
 *
 * The layout is Hive-style partitions by arrival time, the same shape a Cloudflare Pipelines R2
 * sink writes, so Pipelines can replace this writer without changing the hourly job. Arrival
 * partitions (not event days) mean a late event never rewrites an older object: the hourly job
 * reads arrival days D..D+3 to rebuild event day D.
 *
 * A redelivered queue message is written again with the same event_id; the hourly job counts
 * each event_id once.
 */
import type { LakeBucket } from './bucket';
import type { LakeEvent } from './events';

export const LAKE_EVENTS_PREFIX = 'events/v1/';

/** The arrival partition of an instant: `events/v1/dt=YYYY-MM-DD/hr=HH/`. */
export function arrivalPrefix(at: number): string {
	const iso = new Date(at).toISOString();
	return `${LAKE_EVENTS_PREFIX}dt=${iso.slice(0, 10)}/hr=${iso.slice(11, 13)}/`;
}

/** The prefix of a whole arrival day: `events/v1/dt=YYYY-MM-DD/`. */
export function arrivalDayPrefix(day: string): string {
	return `${LAKE_EVENTS_PREFIX}dt=${day}/`;
}

export function toNdjson(events: readonly LakeEvent[]): string {
	return events.map((event) => JSON.stringify(event)).join('\n') + '\n';
}

async function pipeBytes(bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
	const writer = stream.writable.getWriter();
	void writer.write(new Uint8Array(bytes)).then(() => writer.close());
	return new Uint8Array(await new Response(stream.readable as ReadableStream).arrayBuffer());
}

export async function gzip(text: string): Promise<Uint8Array> {
	return pipeBytes(new TextEncoder().encode(text), new CompressionStream('gzip'));
}

export async function gunzip(bytes: ArrayBuffer | Uint8Array): Promise<string> {
	const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	return new TextDecoder().decode(await pipeBytes(view, new DecompressionStream('gzip')));
}

/** Stores one batch of events; returns the object key. Throws when R2 refuses it. */
export async function writeLakeObject(
	bucket: LakeBucket,
	events: readonly LakeEvent[],
	opts: { now?: number; id?: string } = {},
): Promise<string> {
	const now = opts.now ?? Date.now();
	const key = `${arrivalPrefix(now)}${String(now).padStart(13, '0')}-${opts.id ?? crypto.randomUUID()}.ndjson.gz`;
	await bucket.put(key, await gzip(toNdjson(events)), {
		httpMetadata: { contentType: 'application/x-ndjson', contentEncoding: 'gzip' },
		customMetadata: { events: String(events.length), schema: String(events[0]?.v ?? 1) },
	});
	return key;
}

/** Parses one lake object back into events (lines that do not parse are skipped and counted). */
export async function readLakeObject(bucket: LakeBucket, key: string): Promise<{ events: LakeEvent[]; bad: number } | null> {
	const object = await bucket.get(key);
	if (!object) return null;
	const raw = await object.arrayBuffer();
	const text = key.endsWith('.gz') ? await gunzip(raw) : new TextDecoder().decode(raw);
	const events: LakeEvent[] = [];
	let bad = 0;
	for (const line of text.split('\n')) {
		if (!line) continue;
		try {
			events.push(JSON.parse(line) as LakeEvent);
		} catch {
			bad++;
		}
	}
	return { events, bad };
}
