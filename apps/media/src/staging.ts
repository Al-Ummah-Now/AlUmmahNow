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

/** The objects' bodies one after the other, read as the stream is read (never more than one part held). */
export function joinedBodies(bucket: Pick<R2Bucket, 'get'>, keys: string[]): ReadableStream<Uint8Array> {
	let next = 0;
	let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			for (;;) {
				if (!reader) {
					if (next >= keys.length) {
						controller.close();
						return;
					}
					const obj = await bucket.get(keys[next++]!);
					if (!obj) {
						controller.error(new Error('staged part missing'));
						return;
					}
					reader = (obj.body as ReadableStream<Uint8Array>).getReader();
				}
				const { done, value } = await reader.read();
				if (done) {
					reader = null;
					continue;
				}
				controller.enqueue(value);
				return;
			}
		},
		async cancel(reason) {
			await reader?.cancel(reason).catch(() => undefined);
		},
	});
}

/** The staged file at `key` (whole, or joined from its parts), or 404. */
export async function stagedResponse(bucket: StagingBucket, prefix: string, key: string): Promise<Response> {
	const obj = await bucket.get(key);
	if (obj) return new Response(obj.body, { headers: { 'content-length': String(obj.size) } });
	const parts = await stagedParts(bucket, prefix, key.slice(prefix.length));
	if (!parts) return new Response('missing', { status: 404 });
	return new Response(exactly(joinedBodies(bucket, parts.keys), parts.size), { headers: { 'content-length': String(parts.size) } });
}

/**
 * `body` checked to be exactly `size` bytes: a part replaced between the listing and the read
 * fails the stream rather than handing the container a file of another length.
 */
export function exactly(body: ReadableStream<Uint8Array>, size: number): ReadableStream<Uint8Array> {
	if (typeof FixedLengthStream === 'function') {
		const { readable, writable } = new FixedLengthStream(size);
		body.pipeTo(writable).catch(() => undefined);
		return readable;
	}
	let seen = 0;
	return body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				seen += chunk.byteLength;
				if (seen > size) throw new Error('staged file longer than listed');
				controller.enqueue(chunk);
			},
			flush() {
				if (seen !== size) throw new Error('staged file shorter than listed');
			},
		}),
	);
}
