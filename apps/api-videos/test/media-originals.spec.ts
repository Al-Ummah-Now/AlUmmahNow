/**
 * Our own originals (docs/media-delivery/ORIGINALS.md): the TUS PATCH copy, completion, purge.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { originalManifestKey, originalPartKey } from '@al-ummah/shared-types';
import { completeOriginal, deleteOriginal } from '../src/lib/media/originals';

(globalThis as Record<string, unknown>).FixedLengthStream ??= class {
	constructor() {
		return new TransformStream();
	}
};

const VID = '912859ed-e618-4d04-8438-874a74a251dd';

class Bucket {
	store = new Map<string, { bytes: Uint8Array; uploaded: Date }>();
	failPuts = false;
	private t = 0;
	async put(key: string, value: ReadableStream | ArrayBuffer | string) {
		if (this.failPuts) throw new Error('R2 down');
		const bytes = new Uint8Array(await new Response(value as BodyInit).arrayBuffer());
		this.store.set(key, { bytes, uploaded: new Date(Date.now() + ++this.t) });
		return { key };
	}
	async get(key: string) {
		const v = this.store.get(key);
		return v ? { json: async () => JSON.parse(new TextDecoder().decode(v.bytes)) } : null;
	}
	async delete(keys: string | string[]) {
		for (const k of Array.isArray(keys) ? keys : [keys]) this.store.delete(k);
	}
	async list(o: { prefix: string }) {
		return { objects: [...this.store.entries()].filter(([k]) => k.startsWith(o.prefix)).sort(([a], [b]) => a.localeCompare(b)).map(([key, v]) => ({ key, size: v.bytes.length, uploaded: v.uploaded })), truncated: false };
	}
}

