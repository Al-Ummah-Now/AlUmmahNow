/**
 * The real live edge (apps/api-videos/src/lib/live) on a local port, with SQLite for D1 and memory for R2. Sessions,
 * keys, storage, playlists, delivery and recordings are production's code; only the bindings are stand-ins.
 */
import { createServer } from 'node:http';
import { handleLiveEdge } from '../../../apps/api-videos/src/lib/live/edge';
import { insertSession, readSession } from '../../../apps/api-videos/src/lib/live/store';
import { markStreamLive, streamEnd, streamIngest } from '../../../apps/api-videos/src/lib/live/streams';
import { MemoryBucket } from '../../../apps/api-videos/test/helpers';
import { SqliteD1 } from '../../../apps/api-videos/test/search-sqlite-d1';

const HOST = 'live.test';

/** R2 for media: bytes in, bytes out. */
class MediaBucket {
	files = new Map<string, { body: Uint8Array; meta?: { contentType?: string; cacheControl?: string } }>();
	async put(key: string, value: string | ArrayBuffer, opts?: { httpMetadata?: { contentType?: string; cacheControl?: string } }) {
		this.files.set(key, { body: typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value.slice(0)), meta: opts?.httpMetadata });
	}
	async get(key: string) {
		const f = this.files.get(key);
		if (!f) return null;
		return {
			key, size: f.body.length, httpEtag: '"e"', body: f.body, text: async () => new TextDecoder().decode(f.body),
			writeHttpMetadata: (h: Headers) => { if (f.meta?.contentType) h.set('content-type', f.meta.contentType); if (f.meta?.cacheControl) h.set('cache-control', f.meta.cacheControl); },
		};
	}
	async list({ prefix }: { prefix: string }) {
		return { objects: [...this.files].filter(([k]) => k.startsWith(prefix)).map(([key, f]) => ({ key, size: f.body.length })), truncated: false };
	}
	async delete(keys: string | string[]) {
		for (const k of [keys].flat()) this.files.delete(k);
	}
}

export async function startEdge(rtmpUrl: string, port = 0) {
	(globalThis as { caches?: unknown }).caches = { default: { match: async () => undefined, put: async () => undefined, delete: async () => true } };
	const db = new SqliteD1();
	const media = new MediaBucket();
	const videos = new MemoryBucket();
	const env = { SEARCH_DB: db, LIVE_MEDIA: media, videos, LIVE_PUBLIC_HOST: HOST, LIVE_INGEST_SECRET: 'local-e2e-secret', LIVE_RTMP_URL: rtmpUrl } as never;
	const pending = new Set<Promise<unknown>>();
	const ctx = { waitUntil: (p: Promise<unknown>) => { pending.add(p); void p.finally(() => pending.delete(p)); } } as never;
	/** Answers every ingest request with this status while set. */
	const fault = { status: 0 };

	const server = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const c of req) chunks.push(c as Buffer);
		if (fault.status && req.url!.startsWith('/ingest/')) return void res.writeHead(fault.status).end();
		const body = req.method === 'PUT' ? Buffer.concat(chunks) : undefined;
		const answer = await handleLiveEdge(new Request(`https://${HOST}${req.url}`, { method: req.method, body }), env, ctx, { onLive: (e, s) => markStreamLive(e as never, s.stream_id) });
		res.writeHead(answer.status, Object.fromEntries(answer.headers)).end(Buffer.from(await answer.arrayBuffer()));
	});
	await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
	const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	const stream = async (id: string) => (await videos.get(`livestream:${id}`))!.json() as never;
	let made = 0;
	return {
		origin,
		media,
		fault,
		/** A stream as Studio makes one, and what its Go live page shows for OBS. */
		async create() {
			const id = `stream-${++made}`;
			const sessionId = crypto.randomUUID();
			await insertSession(db as never, {
				id: sessionId, stream_id: id, channel_id: null, provider: 'selfhosted', provider_ref: sessionId, reason: 'only', preferred: null, seq: made,
				failover_from: null, failover_error: null, low_latency: 0, is_test: 1, created_at: Date.now(), playback_url: `https://${HOST}/hls/${sessionId}/master.m3u8`, owner_id: null, limit_minutes: null,
			});
			await videos.put(`livestream:${id}`, JSON.stringify({ id, title: id, userId: 'u', status: 'scheduled', provider: 'selfhosted', sessionId }));
			const { ingest } = await streamIngest(env, await stream(id));
			return { id, sessionId, server: ingest!.url, key: ingest!.streamKey, protocol: ingest!.protocol };
		},
		session: (sessionId: string) => readSession(db as never, sessionId),
		/** End stream, as in Studio: the recording is made at once. */
		async end(id: string) {
			await Promise.all(pending);
			await streamEnd(env, await stream(id), 'owner');
			await Promise.all(pending);
		},
		text: async (key: string) => (await media.get(key))?.text() ?? '',
		close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
	};
}

export type Edge = Awaited<ReturnType<typeof startEdge>>;
