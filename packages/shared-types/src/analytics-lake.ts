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
	/** Interface language of the app or site ('en' | 'ar') */
	language?: string;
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

/**
 * Every field a lake event may have (LakeEvent): the only field names a diagnostic may repeat
 * (quarantine), since any other name could itself be personal data (an email, an id).
 */
export const LAKE_EVENT_FIELDS: ReadonlySet<string> = new Set<keyof LakeEvent | 'video_id'>([
	'v', 'event_id', 'type', 'day', 'ts', 'received_at', 'video_id', 'channel_id', 'watch_s', 'retention_buckets', 'traffic', 'referrer_host', 'playback',
	'embed_origin', 'autoplay', 'surface', 'device', 'country', 'campaign', 'language', 'rank_ok', 'viewer_key', 'site', 'landing', 'source', 'link_type',
]);

/** The slice of the R2 binding the lake uses (ANALYTICS_LAKE, bucket al-ummah-now-analytics-lake[-env]). */
export interface LakeObjectBody {
	arrayBuffer(): Promise<ArrayBuffer>;
	text(): Promise<string>;
	/** The object's bytes as a stream (R2ObjectBody.body): read without holding the whole object */
	body?: ReadableStream<Uint8Array> | null;
	customMetadata?: Record<string, string>;
	/** R2's etag and size: the object's identity (a replaced object has another etag) */
	etag?: string;
	size?: number;
}

export interface LakeListed {
	key: string;
	size?: number;
	etag?: string;
	uploaded?: Date | string;
}

/** Which version of an object a reader saw (R2 etag and size). */
export interface LakeObjectIdentity {
	etag?: string;
	size?: number;
}

/** True unless the two identities are known and differ. */
export const sameLakeObject = (a: LakeObjectIdentity, b: LakeObjectIdentity) =>
	(a.etag === undefined || b.etag === undefined || a.etag === b.etag) && (a.size === undefined || b.size === undefined || a.size === b.size);

/**
 * A lake object whose bytes could not be decoded (a corrupt or truncated gzip). Unlike an R2 read
 * error it never heals, so a reader sets the object aside instead of retrying it forever. Carries
 * only the key, the size and the error's class, never content.
 */
export class LakeCorruptObjectError extends Error {
	constructor(
		readonly key: string,
		readonly size: number | null,
		readonly kind: string,
		/** The version that failed to decode: only that version may be deleted */
		readonly etag?: string,
	) {
		super(`analytics lake object ${key} could not be decoded (${kind})`);
		this.name = 'LakeCorruptObjectError';
	}
}

/**
 * An R2 read that ended before the object's size: a transport problem, never corruption. Thrown so
 * the step fails and the queue retries it; the object is left alone.
 */
export class LakeShortReadError extends Error {
	constructor(
		readonly key: string,
		readonly read: number,
		readonly size: number | null,
	) {
		super(`analytics lake object ${key}: read ${read} of ${size ?? 'an unknown number of'} bytes`);
		this.name = 'LakeShortReadError';
	}
}

/** An error's class for a diagnostic: its name and code, never its message (which may quote content). */
export function errorClassOf(error: unknown): string {
	if (!(error instanceof Error)) return typeof error;
	const code = (error as { code?: unknown }).code;
	return typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code) ? `${error.name}:${code}` : error.name;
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
	/** R2's head (metadata only); optional so plain mocks can do without it (get is used then) */
	head?(key: string): Promise<{ etag?: string; size?: number } | null>;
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
 * be deleted once their day's distinct-viewer counts are final (until D+4; a 5-day lifecycle rule on
 * this prefix is the backstop).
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
	// Bad input fails the readable too, which is what the caller sees: never leave this rejection unhandled
	void writer
		.write(new Uint8Array(bytes))
		.then(() => writer.close())
		.catch(() => undefined);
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
	/** The version of the object that was read */
	identity: LakeObjectIdentity;
	/** `expect` was given and the object is another version: nothing was read */
	changed?: boolean;
}

/** A line longer than this is counted as unreadable and skipped, never held whole. */
export const LAKE_MAX_LINE = 1 << 20;
/** After a decoder error, how far past its size and how long the rest of a body is read before it is given up as a short read. */
export const LAKE_DRAIN_MARGIN = 64 * 1024;
export const LAKE_DRAIN_MS = 5_000;

/**
 * Streams one lake object's NDJSON lines: skips the first `skip` lines, then reads until the object
 * ends or `maxLines` lines / `maxBytes` characters were read, without holding the whole object
 * (only the compressed stream and the current chunk). With `each`, every parsed line goes to it
 * instead of `events`, so nothing is held at all. Null when the object is gone. With `expect`, an
 * object of another version (etag or size) is not read: `changed` is set. Bytes that can't be
 * decoded throw LakeCorruptObjectError, but only after all of the object's bytes (its size) were
 * read; a body that ends early throws LakeShortReadError, and an R2 read error is thrown as it is
 * (both may heal: the caller retries).
 */
export async function readLakeLines(
	bucket: LakeBucket,
	key: string,
	options: { skip?: number; maxLines: number; maxBytes: number; each?: (event: LakeEvent) => void; expect?: LakeObjectIdentity },
): Promise<LakeLines | null> {
	const object = await bucket.get(key);
	if (!object) return null;
	const identity: LakeObjectIdentity = { ...(object.etag !== undefined ? { etag: object.etag } : {}), ...(object.size !== undefined ? { size: object.size } : {}) };
	const out: LakeLines = { events: [], bad: 0, next: 0, bytes: 0, done: false, identity };
	if (options.expect && !sameLakeObject(options.expect, identity)) {
		await object.body?.cancel().catch(() => undefined);
		return { ...out, changed: true };
	}
	// The R2 body is wrapped so its bytes are counted and its errors told apart from the decoder's.
	// When the decoder fails, the pipe cancels this wrapper, not the body: the body stays readable, so
	// the rest of it can be counted to tell a corrupt object (all bytes read) from a short read.
	let sourceError: { error: unknown } | null = null;
	let received = 0;
	let complete = false;
	let stopped = false;
	const body: ReadableStream<Uint8Array> = object.body ?? new Blob([await object.arrayBuffer()]).stream();
	const bodyReader = body.getReader();
	let stream = new ReadableStream<Uint8Array>({
		async pull(controller) {
			let chunk: ReadableStreamReadResult<Uint8Array>;
			try {
				chunk = await bodyReader.read();
			} catch (error) {
				sourceError = { error };
				if (!stopped) controller.error(error);
				return;
			}
			if (!chunk.done) {
				received += chunk.value.byteLength;
				if (!stopped) controller.enqueue(chunk.value);
				return;
			}
			// A body that ends before the object's size is a short read, never the end of the data. Without
			// a size (not R2) the read can't be proven whole: it is used, but never called corrupt.
			if (identity.size !== undefined && received < identity.size) {
				sourceError = { error: new LakeShortReadError(key, received, identity.size) };
				if (!stopped) controller.error(sourceError.error);
				return;
			}
			complete = identity.size !== undefined;
			if (!stopped) controller.close();
		},
		cancel: () => {
			stopped = true;
		},
	});
	if (key.endsWith('.gz')) stream = stream.pipeThrough(new DecompressionStream('gzip') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>);
	const reader = stream.pipeThrough(new TextDecoderStream() as unknown as ReadableWritablePair<string, Uint8Array>).getReader();
	const skip = options.skip ?? 0;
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
	/**
	 * Reads the rest of the body (counting it) to tell a corrupt object from a short read. Bounded: a
	 * body that runs past its size by LAKE_DRAIN_MARGIN, or takes over LAKE_DRAIN_MS, is given up as
	 * a short read (retried), so a misbehaving body never holds the step.
	 */
	const drain = async () => {
		if (identity.size === undefined) return; // never called corrupt without a size
		const deadline = Date.now() + LAKE_DRAIN_MS;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			for (;;) {
				const left = deadline - Date.now();
				if (left <= 0) break;
				const result = await Promise.race([
					bodyReader.read(),
					new Promise<null>((resolve) => {
						timer = setTimeout(() => resolve(null), left);
					}),
				]);
				clearTimeout(timer);
				if (!result) break;
				if (result.done) {
					if (received >= identity.size) complete = true;
					break;
				}
				received += result.value.byteLength;
				if (received > identity.size + LAKE_DRAIN_MARGIN) break;
			}
			if (!complete) sourceError = { error: new LakeShortReadError(key, received, identity.size) };
		} catch (error) {
			sourceError = { error };
		} finally {
			clearTimeout(timer);
		}
	};
	const next = async () => {
		try {
			return await reader.read();
		} catch (error) {
			if (sourceError) throw (sourceError as { error: unknown }).error;
			// The decoder failed: corrupt only once every byte of the object was read
			if (!complete) await drain();
			if (sourceError) throw (sourceError as { error: unknown }).error;
			if (!complete) throw new LakeShortReadError(key, received, identity.size ?? null);
			throw new LakeCorruptObjectError(key, identity.size ?? null, errorClassOf(error), identity.etag);
		}
	};
	try {
		for (;;) {
			const { value, done } = await next();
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
		if (!out.done) {
			await reader.cancel().catch(() => undefined);
			await bodyReader.cancel().catch(() => undefined);
		}
	}
}

/**
 * Decodes a lake object's bytes to text. Fewer bytes than the object's size throw
 * LakeShortReadError (retry); bytes of the full size that can't be decoded throw
 * LakeCorruptObjectError (an object without a known size is never called corrupt).
 */
export async function decodeLakeBytes(key: string, raw: ArrayBuffer | Uint8Array, object: LakeObjectIdentity): Promise<string> {
	if (object.size !== undefined && raw.byteLength < object.size) throw new LakeShortReadError(key, raw.byteLength, object.size);
	try {
		return key.endsWith('.gz') ? await gunzipText(raw) : new TextDecoder().decode(raw);
	} catch (error) {
		// Without a size (not R2) the bytes can't be proven whole: retried, never set aside
		if (object.size === undefined) throw new LakeShortReadError(key, raw.byteLength, null);
		throw new LakeCorruptObjectError(key, raw.byteLength, errorClassOf(error), object.etag);
	}
}

/**
 * Reads one lake object back (null when it is gone). An R2 read error is thrown as it is (it may
 * heal); bytes that can't be decoded throw LakeCorruptObjectError.
 */
export async function readLakeObject(bucket: LakeBucket, key: string): Promise<{ events: LakeEvent[]; bad: number } | null> {
	const object = await bucket.get(key);
	if (!object) return null;
	const raw = await object.arrayBuffer();
	return parseNdjson(await decodeLakeBytes(key, raw, object));
}
