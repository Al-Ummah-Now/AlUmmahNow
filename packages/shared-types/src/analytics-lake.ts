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
	list(options?: { prefix?: string; cursor?: string; limit?: number; delimiter?: string }): Promise<{
		objects: LakeListed[];
		truncated: boolean;
		cursor?: string;
		delimitedPrefixes?: string[];
	}>;
	delete(key: string | string[]): Promise<void>;
}

export const LAKE_EVENTS_PREFIX = 'events/v1/';
export const LAKE_COMPACT_PREFIX = 'compact/v1/';

const hourParts = (at: number) => {
	const iso = new Date(at).toISOString();
	return `dt=${iso.slice(0, 10)}/hr=${iso.slice(11, 13)}/`;
};

/** The raw arrival partition of an instant: `events/v1/dt=YYYY-MM-DD/hr=HH/`. */
export function arrivalPrefix(at: number): string {
	return `${LAKE_EVENTS_PREFIX}${hourParts(at)}`;
}

/** The compacted partition of an arrival hour: `compact/v1/dt=YYYY-MM-DD/hr=HH/`. */
export function compactPrefix(at: number): string {
	return `${LAKE_COMPACT_PREFIX}${hourParts(at)}`;
}

/** The arrival hour (epoch ms at its start) of a raw or compacted key, or null. */
export function arrivalHourOfKey(key: string): number | null {
	const m = /^(?:events|compact)\/v1\/dt=(\d{4}-\d{2}-\d{2})\/hr=(\d{2})\//.exec(key);
	if (!m) return null;
	const at = Date.parse(`${m[1]}T${m[2]}:00:00Z`);
	return Number.isFinite(at) ? at : null;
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

/** Stores events as one gzip NDJSON object at `key`. */
export async function putLakeObject(bucket: LakeBucket, key: string, events: readonly LakeEvent[]): Promise<void> {
	await bucket.put(key, await gzipText(toNdjson(events)), {
		httpMetadata: { contentType: 'application/x-ndjson', contentEncoding: 'gzip' },
		customMetadata: { events: String(events.length), schema: String(events[0]?.v ?? LAKE_SCHEMA_VERSION) },
	});
}

/** Reads one lake object back (null when it is gone). */
export async function readLakeObject(bucket: LakeBucket, key: string): Promise<{ events: LakeEvent[]; bad: number } | null> {
	const object = await bucket.get(key);
	if (!object) return null;
	const raw = await object.arrayBuffer();
	return parseNdjson(key.endsWith('.gz') ? await gunzipText(raw) : new TextDecoder().decode(raw));
}
