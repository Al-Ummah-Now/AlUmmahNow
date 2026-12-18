/**
 * D11: serving a creator's staged pre-encoded files to the container (staging.internal, read only).
 *
 * A file up to PREBUILT_LIMITS.maxFileBytes is one staged object. A single-file rendition's
 * `stream.mp4` above it was uploaded in parts (api-videos lib/media/prebuiltUploads.ts) at
 * `<prefix>_parts/<rendition>/<file>/00001` …; the container gets them joined, in order, as one file.
 */

type StagingBucket = Pick<R2Bucket, 'get' | 'list'>;

/** The parts of a staged file in order, or null when they are not 1…n without a gap. */
export async function stagedParts(bucket: StagingBucket, prefix: string, rel: string): Promise<{ keys: string[]; size: number } | null> {
	const base = `${prefix}_parts/${rel}/`;
	const found: Array<{ key: string; size: number }> = [];
	let cursor: string | undefined;
	do {
		const page = await bucket.list({ prefix: base, cursor, limit: 1000 });
		for (const o of page.objects) found.push({ key: o.key, size: o.size });
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	if (!found.length) return null;
	found.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
	for (let i = 0; i < found.length; i++) if (found[i]!.key !== `${base}${String(i + 1).padStart(5, '0')}`) return null;
	return { keys: found.map((o) => o.key), size: found.reduce((n, o) => n + o.size, 0) };
}

/**
 * A writable/readable pair that passes exactly `size` bytes: Workers' FixedLengthStream (native), else
 * a checking TransformStream (Node, tests). Too many or too few bytes error the readable, so a part
 * replaced between the listing and the read fails the stream rather than handing the container a file
 * of another length.
 */
export function fixedLength(size: number): { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> } {
	if (typeof FixedLengthStream === 'function') return new FixedLengthStream(size);
	let seen = 0;
	return new TransformStream<Uint8Array, Uint8Array>({
		transform(chunk, controller) {
			seen += chunk.byteLength;
			if (seen > size) throw new Error('staged file longer than listed');
			controller.enqueue(chunk);
		},
		flush() {
			if (seen !== size) throw new Error('staged file shorter than listed');
		},
	});
}

/**
 * The objects' bodies one after the other, exactly `size` bytes, read as the stream is read (one part
 * at a time).
 *
 * Each R2 body is piped straight into the native FixedLengthStream, so the runtime moves the bytes
 * outside JavaScript. A JS ReadableStream that pulled every chunk (the earlier join) spent CPU per
 * chunk: a 1080p stream.mp4 of ~24 parts (~750 MB) ran the outbound handler past the Worker CPU limit
 * (production 2026-12-15, `GET /1080p/stream.mp4 Worker exceeded CPU time limit` during a bulk import),
 * and the container's retry read it from the start and hit the limit again.
 */
export function joinedBody(bucket: Pick<R2Bucket, 'get'>, keys: string[], size: number, pair = fixedLength(size)): ReadableStream<Uint8Array> {
	const { readable, writable } = pair;
	void (async () => {
		try {
			for (const key of keys) {
				const obj = await bucket.get(key);
				if (!obj) throw new Error('staged part missing');
				await (obj.body as ReadableStream<Uint8Array>).pipeTo(writable, { preventClose: true });
			}
			await writable.close();
		} catch (error) {
			await writable.abort(error).catch(() => undefined);
		}
	})();
	return readable;
}

/** The staged file at `key` (whole, or joined from its parts), or 404. */
export async function stagedResponse(bucket: StagingBucket, prefix: string, key: string): Promise<Response> {
	const obj = await bucket.get(key);
	if (obj) return new Response(obj.body, { headers: { 'content-length': String(obj.size) } });
	const parts = await stagedParts(bucket, prefix, key.slice(prefix.length));
	if (!parts) return new Response('missing', { status: 404 });
	return new Response(joinedBody(bucket, parts.keys, parts.size), { headers: { 'content-length': String(parts.size) } });
}
