import type { LakeBucket, LakeObjectBody } from '../../lake/bucket';

/** In-memory R2 bucket with the operations the lake uses (create-only puts included). */
export class MemoryLakeBucket implements LakeBucket {
	readonly objects = new Map<string, { bytes: Uint8Array; customMetadata?: Record<string, string> | undefined; uploaded: Date }>();
	failPuts = 0;
	puts = 0;

	async put(key: string, value: string | ArrayBuffer | ArrayBufferView, options?: { customMetadata?: Record<string, string>; onlyIf?: { etagDoesNotMatch?: string } }) {
		this.puts++;
		if (this.failPuts > 0) {
			this.failPuts--;
			throw new Error('R2 put failed (test)');
		}
		if (options?.onlyIf?.etagDoesNotMatch === '*' && this.objects.has(key)) return null;
		const bytes =
			typeof value === 'string'
				? new TextEncoder().encode(value)
				: value instanceof ArrayBuffer
					? new Uint8Array(value)
					: new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
		this.objects.set(key, { bytes: new Uint8Array(bytes), customMetadata: options?.customMetadata, uploaded: new Date() });
		return {};
	}

	async get(key: string): Promise<LakeObjectBody | null> {
		const object = this.objects.get(key);
		if (!object) return null;
		const copy = object.bytes.slice();
		return {
			...(object.customMetadata ? { customMetadata: object.customMetadata } : {}),
			arrayBuffer: async () => copy.buffer,
			text: async () => new TextDecoder().decode(copy),
		};
	}

	async list(options: { prefix?: string; cursor?: string; limit?: number; delimiter?: string } = {}) {
		const keys = [...this.objects.keys()].filter((k) => k.startsWith(options.prefix ?? '')).sort();
		const start = options.cursor ? Number(options.cursor) : 0;
		const limit = options.limit ?? 1000;
		const page = keys.slice(start, start + limit);
		const truncated = start + limit < keys.length;
		return {
			objects: page.map((key) => ({ key, size: this.objects.get(key)!.bytes.length, uploaded: this.objects.get(key)!.uploaded })),
			truncated,
			...(truncated ? { cursor: String(start + limit) } : {}),
		};
	}

	async delete(keys: string | string[]) {
		for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key);
	}
}
