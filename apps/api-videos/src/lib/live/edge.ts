/**
 * The self-hosted live edge, served by this worker on the live host
 * (LIVE_PUBLIC_HOST, e.g. live.qa.alummahnow.net):
 *
 *   PUT  /ingest/{sessionId}/{key}/master.m3u8            encoder → R2
 *   PUT  /ingest/{sessionId}/{key}/{rendition}/index.m3u8 (indexes the segments)
 *   PUT  /ingest/{sessionId}/{key}/{rendition}/init.mp4 | init_{n}.mp4 | seg_{n}.m4s   fragmented MP4
 *   PUT  /ingest/{sessionId}/{key}/{rendition}/seg_{n}.ts  MPEG-TS, which needs no init file (OBS over HTTPS)
 *   DELETE /ingest/{sessionId}/{key}/…                     changes nothing; 204 while the session may stream (the RTMP
 *                                                          relay asks this before it takes an encoder)
 *   GET  /hls/{sessionId}/[{token}/]...                    R2 → edge cache → players, while the stream's state
 *                                                          allows it (lib/live/access.ts)
 *   GET  /time                                             server clock (latency harness)
 *
 * Keys are HMACs of the session id and key version (lib/live/providers.ts), so
 * a segment PUT needs no lookup beyond the session's status (cached 5 s).
 * Segments are immutable (cached a year at the edge); playlists 1 s, so many
 * viewers polling one playlist cost one R2 read per second per colo.
 * Delivery counters (requests, bytes, cache hits, R2 reads) are summed per
 * isolate and flushed to the session row every 30 s: cost units without a
 * write per request.
 */
import { logger } from '../logger';
import { isViewToken, mayFetch, sessionState, type SessionState } from './access';
import { INIT_FILE as INIT } from './init-files';
import { initSender } from './old-obs';
import { verifySelfHostedKey, type LiveEnv } from './providers';
import { addSessionCounters, readSession, recordEvent, updateSession, type LiveSessionRow } from './store';
import { perTenant, tenantMap, tenantCacheKey } from '@al-ummah/shared-types';

const SESSION_TTL_MS = 5_000;
const FLUSH_MS = 30_000;
const MAX_SEGMENT = 25 * 1024 * 1024;
const MAX_PLAYLIST = 256 * 1024;

/** How long a browser or the edge may keep a stream's file: a playlist changes every few seconds, a segment never. */
const cacheControlFor = (file: string) => (file.endsWith('.m3u8') ? 'public, max-age=1' : 'public, max-age=31536000, immutable');
/** By the file's name, not by what was stored: MPEG-TS pieces were stored as MP4 before they had a type of their own. */
const contentTypeFor = (file: string) => (file.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : file.endsWith('.ts') ? 'video/mp2t' : 'video/mp4');
const RENDITION = /^[a-z0-9_]{1,16}$/;
const SEGMENT = /^seg_\d{1,20}\.(m4s|ts|mp4)$/;
const UUID = /^[0-9a-f-]{36}$/;

const CORS = {
	'access-control-allow-origin': '*',
	'access-control-allow-methods': 'GET, HEAD, OPTIONS',
	'access-control-allow-headers': 'range',
	'access-control-expose-headers': 'content-length, age, cf-cache-status, x-live-cache',
	'timing-allow-origin': '*',
};

type SessionInfo = Pick<LiveSessionRow, 'id' | 'provider' | 'status' | 'key_version' | 'stream_id' | 'channel_id' | 'first_segment_at' | 'ingest_connected_at' | 'last_segment_at' | 'segments'>;
const sessions = tenantMap<string, { at: number; s: SessionInfo | null }>();

async function sessionInfo(db: D1Database, id: string, now: number, fresh = false): Promise<SessionInfo | null> {
	const hit = sessions.get(id);
	if (!fresh && hit && now - hit.at < SESSION_TTL_MS) return hit.s;
	const s = await readSession(db, id);
	sessions.set(id, { at: now, s });
	if (sessions.size > 500) sessions.delete(sessions.keys().next().value!);
	return s;
}

type Counters = { edge_requests: number; delivered_bytes: number; cache_hits: number; r2_reads: number; ingest_bytes: number; r2_writes: number };
const counters = tenantMap<string, Counters>();
const lastFlush = perTenant(() => 0);

function count(sessionId: string, add: Partial<Counters>): void {
	const c = counters.get(sessionId) ?? { edge_requests: 0, delivered_bytes: 0, cache_hits: 0, r2_reads: 0, ingest_bytes: 0, r2_writes: 0 };
	for (const [k, v] of Object.entries(add)) c[k as keyof Counters] += v ?? 0;
	counters.set(sessionId, c);
}

/** Writes the summed counters (all sessions) when 30 s have passed, or when forced. */
export async function flushEdgeCounters(db: D1Database, force = false, now = Date.now()): Promise<void> {
	if (!force && now - lastFlush.value < FLUSH_MS) return;
	lastFlush.value = now;
	const batch = [...counters.entries()];
	counters.clear();
	for (const [id, c] of batch) {
		try {
			await addSessionCounters(db, id, c);
		} catch (error) {
			logger.warn('[LiveEdge] Counter flush failed', { sessionId: id, error: error instanceof Error ? error.message : String(error) });
		}
	}
}

export interface EdgeHooks {
	/** The session's first segment arrived: mark the stream live (lib/live/streams.ts). */
	onLive(env: LiveEnv, session: SessionInfo): Promise<void>;
}

const text = (status: number, body: string) => new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8', ...CORS } });

export function isLiveHost(env: LiveEnv, host: string | null): boolean {
	return !!env.LIVE_PUBLIC_HOST && !!host && host.toLowerCase() === env.LIVE_PUBLIC_HOST.toLowerCase();
}

export async function handleLiveEdge(request: Request, env: LiveEnv, ctx: ExecutionContext, hooks: EdgeHooks): Promise<Response> {
	const url = new URL(request.url);
	const parts = url.pathname.split('/').filter(Boolean);
	if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...CORS, 'access-control-max-age': '86400' } });
	if (parts[0] === 'time' && parts.length === 1) return Response.json({ now: Date.now() }, { headers: { ...CORS, 'cache-control': 'no-store' } });
	if (!env.SEARCH_DB || !env.LIVE_MEDIA) return text(503, 'Live edge not configured');
	if (parts[0] === 'hls') return deliver(request, env, ctx, parts.slice(1));
	if (parts[0] === 'ingest') return ingest(request, env, ctx, parts.slice(1), hooks);
	return text(404, 'Not found');
}

// ---------------------------------------------------------------------------
// Ingest
// ---------------------------------------------------------------------------

/** The Worker serves playlists verbatim, so each referenced file must belong to the session. */
export function isLocalLivePlaylist(playlist: string, kind: 'master' | 'media'): boolean {
	const lines = playlist.trimEnd().split(/\r?\n/);
	if (lines[0] !== '#EXTM3U') return false;
	const accepts = (uri: string) => {
		if (kind === 'media') return INIT.test(uri) || SEGMENT.test(uri);
		const [rendition, file, ...extra] = uri.split('/');
		return !extra.length && RENDITION.test(rendition) && file === 'index.m3u8';
	};
	for (const raw of lines.slice(1)) {
		const line = raw.trim();
		if (!line) continue;
		if (!line.startsWith('#')) {
			if (!accepts(line)) return false;
			continue;
		}
		if (!line.startsWith('#EXT')) continue;
		for (const uri of line.matchAll(/[:,][ \t]*(?:[A-Z-]+-)?URI[ \t]*=[ \t]*("[^"]*"|[^,]*)/gi)) {
			const value = uri[1];
			if (!value.startsWith('"') || !value.endsWith('"') || !accepts(value.slice(1, -1))) return false;
		}
	}
	return true;
}

async function ingest(request: Request, env: LiveEnv, ctx: ExecutionContext, parts: string[], hooks: EdgeHooks): Promise<Response> {
	const db = env.SEARCH_DB!;
	const now = Date.now();
	const [sessionId, key, ...rest] = parts;
	if (!sessionId || !UUID.test(sessionId) || !key || !rest.length) return text(404, 'Not found');
	const method = request.method;
	if (method !== 'PUT' && method !== 'POST' && method !== 'DELETE') return text(405, 'Method not allowed');
	const session = await sessionInfo(db, sessionId, now);
	if (!session || session.provider !== 'selfhosted') return text(404, 'Unknown session');
	if (!(await verifySelfHostedKey(env, sessionId, session.key_version, key))) return text(403, 'Bad stream key');
	if (session.status !== 'provisioned' && session.status !== 'live') return text(410, 'Session ended');
	// ffmpeg deletes old segments when asked to; we keep them for the VOD.
	if (method === 'DELETE') return new Response(null, { status: 204 });

	const path = rest.join('/');
	let kind: 'master' | 'media' | 'init' | 'segment';
	let rendition = '';
	if (rest.length === 1 && rest[0] === 'master.m3u8') kind = 'master';
	else if (rest.length === 1 && INIT.test(rest[0])) kind = 'init';
	else if (rest.length === 2 && RENDITION.test(rest[0])) {
		rendition = rest[0];
		if (rest[1] === 'index.m3u8') kind = 'media';
		else if (INIT.test(rest[1])) kind = 'init';
		else if (SEGMENT.test(rest[1])) kind = 'segment';
		else return text(400, 'Unexpected file name');
	} else return text(400, 'Unexpected path');

	const body = await request.arrayBuffer();
	const limit = kind === 'segment' || kind === 'init' ? MAX_SEGMENT : MAX_PLAYLIST;
	if (body.byteLength > limit) return text(413, 'Too large');
	let playlist: string | null = null;
	if (kind === 'master' || kind === 'media') {
		playlist = new TextDecoder().decode(body);
		if (!isLocalLivePlaylist(playlist, kind)) return text(400, 'Unexpected playlist reference');
	}
	await env.LIVE_MEDIA!.put(`live/${sessionId}/${path}`, body, {
		httpMetadata: {
			contentType: contentTypeFor(path),
			cacheControl: cacheControlFor(path),
		},
		...(kind === 'init' ? { customMetadata: initSender(request) } : {}),
	});
	count(sessionId, { r2_writes: 1 });
	if (kind === 'segment') {
		// The segment's size is recorded now (the playlist that lists it may reach another isolate);
		// its duration arrives with the playlist (indexMediaPlaylist).
		const seq = Number(/seg_(\d+)\./.exec(rest[1])![1]);
		ctx.waitUntil(
			db
				.prepare('INSERT INTO live_segments (session_id, rendition, seq, uri, duration, bytes, received_at) VALUES (?, ?, ?, ?, 0, ?, ?) ON CONFLICT(session_id, rendition, seq) DO UPDATE SET bytes = excluded.bytes')
				.bind(sessionId, rendition, seq, rest[1], body.byteLength, now)
				.run()
				.catch((e) => logger.warn('[LiveEdge] Segment size record failed', { sessionId, error: String(e) })),
		);
	}
	if (!session.ingest_connected_at) {
		session.ingest_connected_at = now;
		ctx.waitUntil(
			(async () => {
				if (await updateSession(db, sessionId, { ingest_connected_at: now }, ['provisioned', 'live'])) {
					await recordEvent(db, { sessionId, provider: 'selfhosted', kind: 'ingest_connected', at: now });
				}
			})().catch((e) => logger.warn('[LiveEdge] Connect record failed', { sessionId, error: String(e) })),
		);
	}
	if (kind === 'media') {
		try {
			await indexMediaPlaylist(env, ctx, session, rendition, playlist!, now, hooks);
		} catch (error) {
			logger.error('[LiveEdge] Playlist indexing failed', { sessionId, rendition, error: error instanceof Error ? error.message : String(error) });
		}
	}
	ctx.waitUntil(flushEdgeCounters(db).catch(() => undefined));
	return new Response(null, { status: 201, headers: { 'cache-control': 'no-store' } });
}

export interface ParsedSegment {
	seq: number;
	uri: string;
	duration: number;
}

/** Media playlist → its segments with their media sequence numbers. */
export function parseMediaPlaylist(playlist: string): { segments: ParsedSegment[]; targetDuration: number } {
	let mediaSeq = 0;
	let targetDuration = 2;
	let pending: number | null = null;
	const segments: ParsedSegment[] = [];
	for (const raw of playlist.split('\n')) {
		const line = raw.trim();
		if (!line) continue;
		if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) mediaSeq = parseInt(line.slice(22), 10) || 0;
		else if (line.startsWith('#EXT-X-TARGETDURATION:')) targetDuration = parseFloat(line.slice(22)) || targetDuration;
		else if (line.startsWith('#EXTINF:')) pending = parseFloat(line.slice(8)) || 0;
		else if (!line.startsWith('#') && pending !== null) {
			const m = /seg_(\d+)\./.exec(line);
			segments.push({ seq: m ? Number(m[1]) : mediaSeq + segments.length, uri: line.split('/').pop()!, duration: pending });
			pending = null;
		}
	}
	return { segments, targetDuration };
}

async function indexMediaPlaylist(env: LiveEnv, ctx: ExecutionContext, session: SessionInfo, rendition: string, playlist: string, now: number, hooks: EdgeHooks): Promise<void> {
	const db = env.SEARCH_DB!;
	const { segments, targetDuration } = parseMediaPlaylist(playlist);
	if (!segments.length) return;
	// Only rows still without a duration are written (a playlist lists the same segment up to 6 times).
	const stmt = db.prepare(
		'INSERT INTO live_segments (session_id, rendition, seq, uri, duration, bytes, received_at) VALUES (?, ?, ?, ?, ?, 0, ?) ON CONFLICT(session_id, rendition, seq) DO UPDATE SET duration = excluded.duration, uri = excluded.uri WHERE live_segments.duration = 0',
	);
	await db.batch(segments.map((s) => stmt.bind(session.id, rendition, s.seq, s.uri, s.duration, now)));
	// One rendition drives the session clock (the first one the encoder lists), so a reconnect is counted once.
	const fresh = await sessionInfo(db, session.id, now, true);
	if (!fresh) return;
	const gapLimit = Math.max(6_000, targetDuration * 3_000);
	const set: Partial<LiveSessionRow> = { last_segment_at: now };
	if (!fresh.first_segment_at) {
		set.first_segment_at = now;
		set.status = 'live';
	} else if (fresh.last_segment_at && now - fresh.last_segment_at > gapLimit) {
		const gap = now - fresh.last_segment_at;
		await db.prepare('UPDATE live_sessions SET reconnects = reconnects + 1 WHERE id = ?').bind(session.id).run();
		await recordEvent(db, { sessionId: session.id, provider: 'selfhosted', kind: 'reconnect', at: now, value: gap, detail: { rendition } });
	}
	await updateSession(db, session.id, set, ['provisioned', 'live']);
	sessions.set(session.id, { at: now, s: { ...fresh, ...set } as SessionInfo });
	if (set.status === 'live') {
		await recordEvent(db, { sessionId: session.id, provider: 'selfhosted', kind: 'first_segment', at: now, value: fresh.ingest_connected_at ? now - fresh.ingest_connected_at : null });
		ctx.waitUntil(hooks.onLive(env, { ...fresh, ...set } as SessionInfo).catch((e) => logger.warn('[LiveEdge] onLive failed', { sessionId: session.id, error: String(e) })));
	}
}

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

async function deliver(request: Request, env: LiveEnv, ctx: ExecutionContext, parts: string[]): Promise<Response> {
	if (request.method !== 'GET' && request.method !== 'HEAD') return text(405, 'Method not allowed');
	const [sessionId, ...tail] = parts;
	const token = isViewToken(tail[0]) ? tail[0] : null;
	const rest = token ? tail.slice(1) : tail;
	if (!sessionId || !UUID.test(sessionId) || !rest.length || rest.length > 2) return text(404, 'Not found');
	const file = rest[rest.length - 1];
	if (rest.length === 2 && !RENDITION.test(rest[0])) return text(404, 'Not found');
	if (!/\.(m3u8|m4s|mp4|ts)$/.test(file)) return text(404, 'Not found');
	// The stream's state first, before anything kept at the edge
	let state: SessionState;
	try {
		state = await sessionState(env, sessionId);
	} catch (error) {
		logger.error('[LiveEdge] The stream\'s state could not be read; refusing', { sessionId, error: error instanceof Error ? error.message : String(error) });
		return new Response('Unavailable', { status: 503, headers: { ...CORS, 'cache-control': 'no-store', 'retry-after': '2' } });
	}
	if (!(await mayFetch(env, sessionId, state, token))) return new Response('Not found', { status: 404, headers: { ...CORS, 'cache-control': 'no-store' } });
	const url = new URL(request.url);
	// One copy per file, whoever asks for it
	const cacheKey = new Request(tenantCacheKey(`${url.origin}/hls/${sessionId}/${rest.join('/')}`), { method: 'GET' });
	const cache = (caches as unknown as { default: Cache }).default;
	let response = await cache.match(cacheKey);
	let hit = true;
	if (!response) {
		hit = false;
		const object = await env.LIVE_MEDIA!.get(`live/${sessionId}/${rest.join('/')}`);
		count(sessionId, { r2_reads: 1 });
		if (!object) {
			ctx.waitUntil(flushEdgeCounters(env.SEARCH_DB!).catch(() => undefined));
			return new Response('Not found', { status: 404, headers: { ...CORS, 'cache-control': state.access === 'public' ? 'public, max-age=1' : 'no-store' } });
		}
		const headers = new Headers(CORS);
		object.writeHttpMetadata(headers);
		headers.set('etag', object.httpEtag);
		headers.set('content-length', String(object.size));
		response = new Response(object.body, { headers });
		ctx.waitUntil(cache.put(cacheKey, response.clone()));
	}
	const size = Number(response.headers.get('content-length') ?? 0);
	count(sessionId, { edge_requests: 1, delivered_bytes: request.method === 'HEAD' ? 0 : size, cache_hits: hit ? 1 : 0 });
	ctx.waitUntil(flushEdgeCounters(env.SEARCH_DB!).catch(() => undefined));
	const out = new Response(request.method === 'HEAD' ? null : response.body, response);
	// Also for a piece stored, or kept at the edge, under another type
	out.headers.set('content-type', contentTypeFor(file));
	out.headers.set('x-live-cache', hit ? 'HIT' : 'MISS');
	// Set on every answer: the zone's browser cache time replaces the header of a cached copy (hours, which froze live
	// playlists in viewers' browsers). Not for everyone: no browser or proxy keeps it.
	out.headers.set('cache-control', state.access === 'public' ? cacheControlFor(file) : 'private, no-store');
	return out;
}
