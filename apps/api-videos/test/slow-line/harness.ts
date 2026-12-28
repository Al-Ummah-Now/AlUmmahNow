/**
 * The upload server in workerd (Miniflare) behind Cloudflare's edge and a slow, broken line (scripts/slow-line), with a
 * client that sizes its pieces by the speed it measures, or sends pieces of a fixed size. `SLOW_UPLOADS_SRC` names another src folder, to measure
 * an older server the same way.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initialMedia } from '../../src/lib/media/refs';
import { startEdge } from '../../../../scripts/slow-line/edge.mjs';
import { startSlowLine } from '../../../../scripts/slow-line/slow-line.mjs';
import { videoFixture } from '../helpers';

const HERE = dirname(fileURLToPath(import.meta.url));
const fromWrangler = createRequire(createRequire(import.meta.url).resolve('wrangler/package.json'));
const { Miniflare } = fromWrangler('miniflare');
const { build } = fromWrangler('esbuild');

/** Bunny's upload service: keeps what came of a broken PATCH, and says so only in HEAD. */
function fakeBunny() {
	const uploads = new Map<string, Buffer>();
	const lengths = new Map<string, number>();
	/** Uploads to forget, once, when they hold so many bytes */
	const loseAt = new Map<string, number>();
	const answer = (status: number, headers: Record<string, string> = {}) => new Response(null, { status, headers });
	return {
		/** What Bunny holds of one of our videos */
		data: (video: string) => uploads.get(`/tusupload/${video}`)!,
		loseAt: (video: string, bytes: number) => void loseAt.set(`/tusupload/${video}`, bytes),
		async fetch(request: Request): Promise<Response> {
			const path = new URL(request.url).pathname;
			if (request.method === 'POST' && path === '/tusupload') {
				const id = `/tusupload/${request.headers.get('VideoId')}`;
				uploads.set(id, Buffer.alloc(0));
				lengths.set(id, Number(request.headers.get('Upload-Length')));
				return answer(201, { Location: id });
			}
			const video = /^\/library\/123\/videos\/([^/]+)$/.exec(path);
			if (video) {
				const held = uploads.get(`/tusupload/${video[1]}`)?.length;
				return Response.json({ guid: video[1], status: held !== undefined && held === lengths.get(`/tusupload/${video[1]}`) ? 1 : 0 });
			}
			const data = uploads.get(path);
			if (!data) return answer(404);
			if (data.length >= (loseAt.get(path) ?? Infinity)) {
				loseAt.delete(path);
				uploads.delete(path);
				return answer(404);
			}
			if (request.method === 'HEAD') return answer(200, { 'Upload-Offset': String(data.length) });
			if (Number(request.headers.get('Upload-Offset')) !== data.length) return answer(409);
			const got: Uint8Array[] = [];
			try {
				for await (const chunk of request.body as unknown as AsyncIterable<Uint8Array>) got.push(chunk);
			} finally {
				uploads.set(path, Buffer.concat([data, ...got]));
			}
			return answer(204, { 'Upload-Offset': String(uploads.get(path)!.length) });
		},
	};
}

export async function startServer(entry = 'worker.ts') {
	const src = process.env.SLOW_UPLOADS_SRC;
	const { outputFiles } = await build({
		entryPoints: [join(HERE, entry)], bundle: true, write: false, format: 'esm', platform: 'node', target: 'es2024',
		conditions: ['workerd', 'worker', 'browser', 'import'], external: ['cloudflare:*', 'node:*'], logLevel: 'error',
		...(src ? { plugins: [{ name: 'src', setup: (b: any) => b.onResolve({ filter: /^\.\.\/\.\.\/src\// }, (a: any) => ({ path: `${resolve(src, a.path.slice('../../src/'.length))}.ts` })) }] } : {}),
	});
	const config = readFileSync(join(HERE, '../../wrangler.jsonc'), 'utf8');
	const compatibilityDate = /"compatibility_date": "([\d-]+)"/.exec(config)![1]!;
	const compatibilityFlags = JSON.parse(/"compatibility_flags": (\[[^\]]*\])/.exec(config)![1]!) as string[];
	const bunny = fakeBunny();
	const options = {
		modules: true, script: outputFiles[0].text, compatibilityDate, compatibilityFlags,
		durableObjects: { TUS_UPLOAD_GATE: { className: 'TusUploadGate', useSQLite: true } },
		r2Buckets: ['videos', 'global_settings', 'MEDIA_ORIGINALS'], kvNamespaces: ['TUS_SESSIONS'], queueProducers: ['queue', 'ADMIN_JOBS_QUEUE'], d1Databases: ['SEARCH_DB'],
		bindings: { 'bunny-stream-key': 'k', bunny_stream_library_id: '123', LOG_LEVEL: 'error', TUS_VERSION: '1.0.0' },
		outboundService: (request: Request) => bunny.fetch(request),
	};
	const mf = new Miniflare(options);
	let url: URL = await mf.ready;
	const edge = await startEdge({ target: () => url.host, idleMs: 3000 });
	const stores = async () => ({
		videos: await mf.getR2Bucket('videos'), originals: await mf.getR2Bucket('MEDIA_ORIGINALS'), sessions: await mf.getKVNamespace('TUS_SESSIONS'),
	});
	let { videos, originals, sessions } = await stores();
	// The tables an upload and its admin job write
	const tables = readFileSync(join(HERE, '../../migrations/search.schema.snapshot.sql'), 'utf8').split(/;\s*\n/)
		.map((sql) => sql.replace(/^\s*--.*$/gm, '').trim()).filter((sql) => /^CREATE TABLE (IF NOT EXISTS )?"?(admin_job\w*|upload_progress|media_originals)\b/i.test(sql));
	await (await mf.getD1Database('SEARCH_DB')).batch(await Promise.all(tables.map(async (sql) => (await mf.getD1Database('SEARCH_DB')).prepare(sql))));

	return {
		/** The edge: nothing reaches the server past it */
		host: edge.host,
		edge,
		bunny,
		close: async () => {
			await edge.close();
			await mf.dispose();
		},
		/** The server ends in the middle of everything and comes back with what it had stored. */
		async restart() {
			await mf.setOptions(options);
			url = await mf.ready;
			({ videos, originals, sessions } = await stores());
		},
		/** The upload's session ran out; only the video's record still knows it. */
		forgetSession: (path: string) => sessions.delete(`tus:upload:${path.split('/').pop()!.split('.')[0]}`) as Promise<void>,
		/** What initiate leaves behind; answers the upload's path. */
		async create(id: string, size: number, to: 'r2' | 'bunny' = 'r2'): Promise<string> {
			await videos.put(id, JSON.stringify(videoFixture({
				id, userId: 'alice', channelId: 'ch', uploadStatus: 'uploading', fileSize: size,
				media: initialMedia([to], { videoId: id, ...(to === 'bunny' ? { bunnyGuid: id, bunnyLibraryId: 123 } : {}) }),
			})));
			await sessions.put(`tus:session:${id}`, JSON.stringify({ videoId: id, userId: 'alice', channelId: 'ch', tusHeaders: {}, expiresAt: '2099-01-01T00:00:00.000Z' }));
			const res = await fetch(`http://${edge.host}/api/videos/tus`, {
				method: 'POST',
				headers: { 'Tus-Resumable': '1.0.0', 'Upload-Length': String(size), 'Upload-Metadata': `tusSessionId ${btoa(id)}` },
			});
			if (res.status !== 201) throw new Error(`create: ${res.status} ${await res.text()}`);
			return new URL(res.headers.get('Location')!).pathname;
		},
		/** The stored parts and the hash of the file they make. */
		async stored(id: string) {
			const keys: { key: string; size: number }[] = [];
			let cursor: string | undefined;
			do {
				const page = await originals.list({ prefix: `src/${id}/`, cursor });
				keys.push(...page.objects.filter((o: { key: string }) => !o.key.endsWith('manifest.json')));
				cursor = page.truncated ? page.cursor : undefined;
			} while (cursor);
			const hash = createHash('sha256');
			let end = 0;
			for (const { key, size } of keys) {
				const at = Number(key.split('/').pop());
				if (at > end) throw new Error(`gap at ${end}`);
				hash.update(Buffer.from(await (await originals.get(key)).arrayBuffer()).subarray(end - at));
				end = Math.max(end, at + size);
			}
			return { parts: keys.length, bytes: end, hash: hash.digest('hex'), manifest: (await originals.head(`src/${id}/manifest.json`)) !== null };
		},
	};
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const MIN_PIECE = 64 * 1024;

/**
 * Sends `data` and after any failure asks HEAD and goes on from there. Without `piece` each piece is sized to last
 * `pieceMs` at the speed of the one before it, and a break halves it, as the apps and the website do.
 */
export async function upload(server: Awaited<ReturnType<typeof startServer>>, line: object, id: string, data: Buffer, o: {
	piece?: number; pieceMs?: number; to?: 'r2' | 'bunny'; cutMode?: 'reset' | 'silent'; limitMs?: number; stallMs?: number; seed?: number;
}) {
	const path = await server.create(id, data.length, o.to);
	const slow = await startSlowLine({ line, target: server.host, cutMode: o.cutMode, seed: o.seed });
	const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
	const send = (method: string, headers: Record<string, string>, body?: Buffer) => new Promise<{ status: number; offset: number }>((resolve, reject) => {
		const req = http.request(slow.url + path, { method, agent, headers: { 'Tus-Resumable': '1.0.0', ...headers } }, (res) => {
			res.resume().on('end', () => resolve({ status: res.statusCode!, offset: Number(res.headers['upload-offset'] ?? NaN) })).on('error', reject);
		});
		// The app's own watch over a silent line: nothing moved for stallMs
		let passed = -1;
		const watch = setInterval(() => {
			const now = slow.stats().up + slow.stats().down;
			if (now === passed) req.destroy(new Error('stalled'));
			passed = now;
		}, o.stallMs ?? 3000);
		req.on('close', () => clearInterval(watch)).on('error', reject).end(body);
	});
	const started = performance.now();
	const over = () => performance.now() - started > (o.limitMs ?? 60_000);
	let offset = 0;
	let breaks = 0;
	let wentBack = 0;
	let known = true;
	let size = o.piece ?? MIN_PIECE;
	while (offset < data.length && !over()) {
		try {
			if (!known) {
				const head = await send('HEAD', {});
				if (head.status !== 200) throw new Error(`HEAD ${head.status}`);
				if (head.offset < offset) wentBack++;
				offset = head.offset;
				known = true;
				continue;
			}
			const piece = data.subarray(offset, offset + size);
			const from = performance.now();
			const res = await send('PATCH', { 'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': String(offset), 'Content-Length': String(piece.length) }, piece);
			if (res.status !== 204) throw new Error(`PATCH ${res.status}`);
			offset = res.offset;
			if (!o.piece) size = Math.max(MIN_PIECE, Math.min(size * 4, 64 * 1024 * 1024, Math.round((piece.length / (performance.now() - from)) * (o.pieceMs ?? 250))));
		} catch {
			breaks++;
			if (!o.piece) size = Math.max(MIN_PIECE, size >> 1);
			known = false;
			await sleep(100);
		}
	}
	const seconds = (performance.now() - started) / 1000;
	const { up, cuts } = slow.stats();
	agent.destroy();
	await slow.close();
	return { finished: offset >= data.length, offset, seconds, sent: up / data.length, cuts, breaks, wentBack };
}
