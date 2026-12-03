/**
 * The analytics lake's file format (owner decision 2026-12-03 "Lake plan", wiki AUN-ANALYTICS-LAKE).
 *
 * The processor writes every counted analytics event as one line of gzip NDJSON, one object per
 * queue batch, under the hour it received it:
 *
 *   events/v1/dt=YYYY-MM-DD/hr=HH/<epoch ms, 13 digits>-<uuid>.ndjson.gz     (raw, apps/processor src/lake)
 *   compact/v1/dt=YYYY-MM-DD/hr=HH/<part>.ndjson.gz                          (closed hours merged, api-videos lake rebuild)
 *
 * Hive-style arrival partitions are what a Cloudflare Pipelines R2 sink writes, so Pipelines can
 * replace the writer later. A late event never rewrites an older object: event day D is rebuilt from
 * arrival days D..D+3. A redelivered message is written again with the same event_id; readers count
 * each event_id once.
 */

/** Bumped when a field changes meaning; readers skip versions they do not know. */
export const LAKE_SCHEMA_VERSION = 1;

/** Event days are final this many days after the day (late events are accepted for 72 h). */
export const LAKE_LATE_DAYS = 3;

export type LakeEventType = 'view' | 'watch_time' | 'retention' | 'visit' | 'short_link';

export interface LakeEvent {
	v: typeof LAKE_SCHEMA_VERSION;
	/** Unique per counted event and stable across queue redeliveries (the queue message id, `:<n>` for batches) */
	event_id: string;
	type: LakeEventType;
	/** UTC day the counters count the event on (YYYY-MM-DD) */
	day: string;
	/** Event time (ISO) */
	ts: string;
	/** When the processor read it (ISO) */
	received_at: string;
	video_id?: string;
	channel_id?: string;
	/** Watched seconds (view: the optional watchTime of the view; watch_time: capped at 60 like the counters) */
	watch_s?: number;
	/** Retention buckets newly reached (sorted, unique) */
	retention_buckets?: number[];
	traffic?: string;
	referrer_host?: string;
	/** 'watch' | 'embed' */
	playback?: string;
	embed_origin?: string;
	autoplay?: boolean;
	surface?: string;
	device?: string;
	country?: string;
	campaign?: string;
	/** May count toward Popular/Trending (api-videos decided: never the owner, staff, test accounts, crawlers or autoplay) */
	rank_ok?: boolean;
	/** Daily keyed hash of the qualified viewer (only when rank_ok) */
	viewer_key?: string;
	/** visit / short_link: the site counter entity ('videos' | 'short-links') */
	site?: string;
	landing?: string;
	source?: string;
	link_type?: string;
}

/** The slice of the R2 binding the lake uses (ANALYTICS_LAKE, bucket al-ummah-now-analytics-lake[-env]). */
export interface LakeObjectBody {
	arrayBuffer(): Promise<ArrayBuffer>;
	text(): Promise<string>;
	/** The object's bytes as a stream (R2ObjectBody.body): read without holding the whole object */
	body?: ReadableStream<Uint8Array> | null;
	customMetadata?: Record<string, string>;
}

export interface LakeListed {
	key: string;
	size?: number;
	uploaded?: Date | string;
}

export interface LakeBucket {
	put(
		key: string,
		value: string | ArrayBuffer | ArrayBufferView,
		options?: {
			httpMetadata?: { contentType?: string; contentEncoding?: string };
			customMetadata?: Record<string, string>;
			onlyIf?: { etagDoesNotMatch?: string; etagMatches?: string };
		},
	): Promise<unknown>;
	get(key: string): Promise<LakeObjectBody | null>;
	list(options?: { prefix?: string; cursor?: string; startAfter?: string; limit?: number; delimiter?: string }): Promise<{
		objects: LakeListed[];
		truncated: boolean;
		cursor?: string;
		delimitedPrefixes?: string[];
	}>;
	delete(key: string | string[]): Promise<void>;
}

export const LAKE_EVENTS_PREFIX = 'events/v1/';
export const LAKE_COMPACT_PREFIX = 'compact/v1/';
/**
 * Qualified-viewer pairs ({ v, day, video_id, viewer_key }), kept apart from the events so they can
 * be deleted once their day's distinct-viewer counts are final (no viewer hash outlives the 3-day
 * key window; a 4-day lifecycle rule on this prefix is the backstop).
 */
export const LAKE_VIEWERS_PREFIX = 'viewers/v1/';

const hourParts = (at: number) => {
	const iso = new Date(at).toISOString();
	return `dt=${iso.slice(0, 10)}/hr=${iso.slice(11, 13)}/`;
};

/** The raw arrival partition of an instant: `events/v1/dt=YYYY-MM-DD/hr=HH/`. */
export function arrivalPrefix(at: number): string {
	return `${LAKE_EVENTS_PREFIX}${hourParts(at)}`;
}

/**
 * Shards per event day. Every shard of every rebuilt day is read each run, and a shard's working
 * set (distinct event ids, viewer pairs and totals) is capped at SHARD_KEYS_MAX in the rebuild, so
 * this sets the most distinct events a day can hold (32 × 150,000). Changing it re-shards only new
 * compactions: change it with the rebuild paused until five days have passed.
 */
export const LAKE_SHARDS = 32;

/**
 * The compacted events of an event day and shard: `compact/v1/day=YYYY-MM-DD/shard=N/`, sharded by
 * event id (lakeShardOf), so every copy of an event lands in one shard and is counted once there.
 * They hold no viewer key. Parts are named
 * `<arrival hour ms, 13 digits>-<hash of the raw objects read>-<n>.ndjson.gz` and never overwritten.
 */
export function compactShardPrefix(day: string, shard: number): string {
	return `${LAKE_COMPACT_PREFIX}day=${day}/shard=${shard}/`;
}

/**
 * The qualified-viewer pairs of an event day, sharded by viewer key (lakeViewerShardOf):
 * `viewers/v1/day=YYYY-MM-DD/shard=N/`, named like the event parts. Every ranked copy of a view
 * writes its pair; distinct counting makes repeated pairs harmless, and a viewer's pairs share one
 * shard, so per-shard distinct counts add up.
 */
export function viewerShardPrefix(day: string, shard: number): string {
	return `${LAKE_VIEWERS_PREFIX}day=${day}/shard=${shard}/`;
}

function fnv1a(text: string, shards: number): number {
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash % shards;
}

/**
 * The shard of an event: FNV-1a of its event id only. A copy redelivered after its day's viewer key
 * expired has no viewer key, so sharding by viewer would split the copies across shards and count
 * them twice.
 */
export function lakeShardOf(event: Pick<LakeEvent, 'event_id'>, shards = LAKE_SHARDS): number {
	return fnv1a(event.event_id, shards);
}

/** The viewer shard of a qualified-viewer pair: FNV-1a of the viewer key. */
export function lakeViewerShardOf(viewerKey: string, shards = LAKE_SHARDS): number {
	return fnv1a(viewerKey, shards);
}

/** The arrival hour (epoch ms at its start) of a raw key, or of a compact part (from its name), or null. */
export function arrivalHourOfKey(key: string): number | null {
	const raw = /^events\/v1\/dt=(\d{4}-\d{2}-\d{2})\/hr=(\d{2})\//.exec(key);
	if (raw) {
		const at = Date.parse(`${raw[1]}T${raw[2]}:00:00Z`);
		return Number.isFinite(at) ? at : null;
	}
	const part = /^(?:compact|viewers)\/v1\/day=\d{4}-\d{2}-\d{2}\/shard=\d+\/(\d{13})-/.exec(key);
	return part ? Number(part[1]) : null;
}

export function toNdjson(events: readonly LakeEvent[]): string {
	return events.map((event) => JSON.stringify(event)).join('\n') + '\n';
}

/** Parses NDJSON lines; lines that do not parse are counted, not thrown. */
export function parseNdjson(text: string): { events: LakeEvent[]; bad: number } {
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

async function pipeBytes(bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
	const writer = stream.writable.getWriter();
	void writer.write(new Uint8Array(bytes)).then(() => writer.close());
	return new Uint8Array(await new Response(stream.readable as ReadableStream).arrayBuffer());
}

export function gzipText(text: string): Promise<Uint8Array> {
	return pipeBytes(new TextEncoder().encode(text), new CompressionStream('gzip'));
}

export async function gunzipText(bytes: ArrayBuffer | Uint8Array): Promise<string> {
	return new TextDecoder().decode(await pipeBytes(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), new DecompressionStream('gzip')));
}

/** Stores events as one gzip NDJSON object at `key`; `createOnly` never replaces an existing object. */
export async function putLakeObject(bucket: LakeBucket, key: string, events: readonly LakeEvent[], options: { createOnly?: boolean } = {}): Promise<void> {
	await bucket.put(key, await gzipText(toNdjson(events)), {
		httpMetadata: { contentType: 'application/x-ndjson', contentEncoding: 'gzip' },
		customMetadata: { events: String(events.length), schema: String(events[0]?.v ?? LAKE_SCHEMA_VERSION) },
		...(options.createOnly ? { onlyIf: { etagDoesNotMatch: '*' } } : {}),
	});
}

export interface LakeLines {
	/** The parsed lines (empty when `each` took them) */
	events: LakeEvent[];
	/** Lines that did not parse */
	bad: number;
	/** The line index to resume from (lines before it are done) */
	next: number;
	/** Characters of the lines read (not counting skipped ones) */
	bytes: number;
	/** The object ended */
	done: boolean;
}

/** A line longer than this is counted as unreadable and skipped, never held whole. */
export const LAKE_MAX_LINE = 1 << 20;

/**
 * Streams one lake object's NDJSON lines: skips the first `skip` lines, then reads until the object
 * ends or `maxLines` lines / `maxBytes` characters were read, without holding the whole object
 * (only the compressed stream and the current chunk). With `each`, every parsed line goes to it
 * instead of `events`, so nothing is held at all. Null when the object is gone.
 */
export async function readLakeLines(
	bucket: LakeBucket,
	key: string,
	options: { skip?: number; maxLines: number; maxBytes: number; each?: (event: LakeEvent) => void },
): Promise<LakeLines | null> {
	const object = await bucket.get(key);
	if (!object) return null;
	let stream: ReadableStream<Uint8Array> = object.body ?? new Blob([await object.arrayBuffer()]).stream();
	if (key.endsWith('.gz')) stream = stream.pipeThrough(new DecompressionStream('gzip') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>);
	const reader = stream.pipeThrough(new TextDecoderStream() as unknown as ReadableWritablePair<string, Uint8Array>).getReader();
	const skip = options.skip ?? 0;
	const out: LakeLines = { events: [], bad: 0, next: 0, bytes: 0, done: false };
	let read = 0;
	let buffer = '';
	let overlong = false;
	const take = (line: string, tooLong: boolean) => {
		const index = out.next++;
		if (index < skip) return;
		read++;
		out.bytes += line.length;
		if (tooLong) {
			out.bad++;
			return;
		}
		if (!line) return;
		let event: LakeEvent;
		try {
			event = JSON.parse(line) as LakeEvent;
		} catch {
			out.bad++;
			return;
		}
		if (options.each) options.each(event);
		else out.events.push(event);
	};
	const full = () => read >= options.maxLines || out.bytes >= options.maxBytes;
	try {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			buffer += value;
			let newline: number;
			while ((newline = buffer.indexOf('\n')) >= 0) {
				take(buffer.slice(0, newline), overlong);
				overlong = false;
				buffer = buffer.slice(newline + 1);
				if (full()) return out;
			}
			if (buffer.length > LAKE_MAX_LINE) {
				overlong = true;
				buffer = '';
			}
		}
		if (buffer || overlong) take(buffer, overlong);
		out.done = true;
		return out;
	} finally {
		if (!out.done) await reader.cancel().catch(() => undefined);
	}
}

/** Reads one lake object back (null when it is gone). */
export async function readLakeObject(bucket: LakeBucket, key: string): Promise<{ events: LakeEvent[]; bad: number } | null> {
	const object = await bucket.get(key);
	if (!object) return null;
	const raw = await object.arrayBuffer();
	return parseNdjson(key.endsWith('.gz') ? await gunzipText(raw) : new TextDecoder().decode(raw));
}
