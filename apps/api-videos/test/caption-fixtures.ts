/** Caption runs and buckets for the tests: what the processor leaves when a run ends, and a bucket whose objects a test reads and writes as a plain record. */
import { captionVersionKey, type CaptionDraft } from '@al-ummah/shared-types';
import { MemoryBucket } from './helpers';

/** A MemoryBucket with its texts also at `objects[key]`. */
export class RecordBucket extends MemoryBucket {
	readonly objects: Record<string, string>;
	constructor(initial: Record<string, string> = {}) {
		super();
		const { store, uploaded } = this;
		this.objects = new Proxy({} as Record<string, string>, {
			get: (_, key) => store.get(String(key)),
			has: (_, key) => store.has(String(key)),
			set: (_, key, value: string) => {
				store.set(String(key), value);
				uploaded.set(String(key), new Date());
				return true;
			},
			deleteProperty: (_, key) => store.delete(String(key)) || true,
			ownKeys: () => [...store.keys()],
			getOwnPropertyDescriptor: (_, key) => (store.has(String(key)) ? { value: store.get(String(key)), enumerable: true, configurable: true, writable: true } : undefined),
		});
		Object.assign(this.objects, initial);
	}
}

/** Writes the text of a run's version, as the processor does just before it reports `ready`. */
export async function runWrote(env: { SEARCH_DB: unknown; subtitles: unknown }, jobId: string, over: Partial<CaptionDraft> = {}): Promise<string> {
	const row = (await (env.SEARCH_DB as D1Database)
		.prepare('SELECT v.id, v.video_id, v.language, v.kind, v.created_at, v.source_language FROM caption_versions v JOIN caption_jobs j ON j.version_id = v.id WHERE j.id = ?')
		.bind(jobId)
		.first<{ id: string; video_id: string; language: string; kind: string; created_at: string; source_language: string | null }>())!;
	const key = captionVersionKey(row.video_id, row.language, row.id);
	const translated = row.kind === 'translate';
	const file: CaptionDraft & { versionId: string } = {
		v: 1, versionId: row.id, videoId: row.video_id, language: row.language, version: 1, edited: false,
		kind: translated ? 'translation' : 'source', origin: translated ? 'translation' : 'transcription', ...(row.source_language ? { sourceLanguage: row.source_language } : {}),
		machine: { provider: 'workers-ai', model: 'm', jobId },
		cues: [{ id: 'c1', startMs: 0, endMs: 1000, segments: [{ type: 'speech', text: 'spoken words' }] }],
		createdAt: row.created_at, updatedAt: row.created_at, updatedBy: '', ...over,
	};
	await (env.subtitles as MemoryBucket).put(key, JSON.stringify(file));
	return row.id;
}
