/**
 * Live stream records (R2 `livestream:{id}` in the videos bucket) and their
 * sessions: the API layer over lib/live/service.ts.
 *
 * The record carries the provider-neutral fields every client reads
 * (`provider`, `sessionId`, `playbackUrl`) and, for the owner only, the
 * encoder settings. `providerMove` (set by an admin) applies to the next
 * session; a session that is live is never moved.
 */
import { LIVE_METADATA_TABLE, isReviewCleared, type LiveProviderId, tenantMap } from '@al-ummah/shared-types';
import { ownerOfRecord } from '../channelAccess';
import { NonVideoRepository } from '../r2Repo';
import { logger } from '../logger';
import { announceLiveStarted } from '../notification-events';
import type { LiveEnv } from './providers';
import { currentBitrateKbps, endSession, provisionSession, refreshBunnySession, sessionIngest, sessionState, startSession, setOnSessionEnded, type SessionTier } from './service';
import { readSession, type LiveSessionRow } from './store';
import { removeStreamThumbnails } from './thumbnail';
import { setOnVodReady } from './vod-ready';
import { startLiveVodReview, type LiveReviewEnv } from '../review/live';

export interface LiveStreamRecord {
	id: string;
	title: string;
	userId: string;
	channelId?: string | null;
	status: 'scheduled' | 'live' | 'ended' | 'cancelled';
	actualStartTime?: string;
	actualEndTime?: string;
	dateModified?: string;
	provider?: LiveProviderId;
	sessionId?: string | null;
	playbackUrl?: string | null;
	vodUrl?: string | null;
	providerMove?: LiveProviderId | null;
	isTest?: boolean;
	rtmpUrl?: string;
	streamKey?: string;
	streamUrl?: string;
	[k: string]: unknown;
}

export type StreamsEnv = LiveEnv & { videos: R2Bucket; channels?: R2Bucket; queue?: Queue; NOTIFICATIONS_DB?: D1Database };

const repo = (env: StreamsEnv) => new NonVideoRepository<LiveStreamRecord>(env.videos);
export const streamKey = (id: string) => `livestream:${id}`;

export async function readStream(env: StreamsEnv, id: string): Promise<LiveStreamRecord | null> {
	return repo(env).getObject(streamKey(id));
}

/** Provisions the stream's first (or next) session and stores it on the record. */
export async function attachSession(env: StreamsEnv, stream: LiveStreamRecord, now = Date.now(), tier: SessionTier = {}): Promise<{ stream: LiveStreamRecord; session: LiveSessionRow }> {
	const { session } = await provisionSession(env, { id: stream.id, title: stream.title, userId: stream.userId, channelId: stream.channelId, providerMove: stream.providerMove ?? null, isTest: stream.isTest }, now, tier);
	const updated = await repo(env).updateObject(streamKey(stream.id), (fresh) => {
		fresh.provider = session.provider;
		fresh.sessionId = session.id;
		fresh.playbackUrl = session.playback_url;
		fresh.providerMove = null;
		fresh.dateModified = new Date(now).toISOString();
		// Old clients read rtmpUrl/streamKey; the Go live page reads /ingest.
		delete fresh.rtmpUrl;
		delete fresh.streamKey;
		delete fresh.streamUrl;
	});
	return { stream: updated ?? stream, session };
}

/** The stream's current session, provisioning one when it has none or its last one is over. */
export async function currentSession(env: StreamsEnv, stream: LiveStreamRecord, opts: { provision: boolean; now?: number; tier?: SessionTier }): Promise<{ stream: LiveStreamRecord; session: LiveSessionRow | null }> {
	const now = opts.now ?? Date.now();
	const existing = stream.sessionId && env.SEARCH_DB ? await readSession(env.SEARCH_DB, stream.sessionId) : null;
	const reusable = existing && (existing.status === 'provisioned' || existing.status === 'live');
	// A pending admin move replaces a session that has not started yet.
	const moved = existing && existing.status === 'provisioned' && stream.providerMove && stream.providerMove !== existing.provider;
	if (reusable && !moved) return { stream, session: existing };
	if (!opts.provision) return { stream, session: existing };
	if (moved) await endSession(env, existing!, 'moved', now);
	return attachSession(env, stream, now, opts.tier);
}

/**
 * The encoder settings. An app that streams from its own camera can only push HTTPS HLS, which the self-hosted
 * edge takes: `httpsHls` moves a session nothing has been sent to there, as an admin's move does. The answer still
 * says which protocol it is, since a stream already on air stays where it is and self-hosted may take no streams.
 */
export async function streamIngest(env: StreamsEnv, stream: LiveStreamRecord, tier: SessionTier = {}, opts: { httpsHls?: boolean } = {}) {
	const wanted: LiveStreamRecord = opts.httpsHls ? { ...stream, providerMove: 'selfhosted' } : stream;
	const { stream: s, session } = await currentSession(env, wanted, { provision: stream.status !== 'ended' && stream.status !== 'cancelled', tier });
	if (!session) return { stream: s, session: null, ingest: null };
	return { stream: s, session, ingest: await sessionIngest(env, session, opts) };
}

export async function streamStart(env: StreamsEnv, stream: LiveStreamRecord, now = Date.now(), tier: SessionTier = {}) {
	const { stream: s, session } = await currentSession(env, { ...stream, status: 'scheduled' }, { provision: true, now, tier });
	const started = await startSession(env, session!, s, now, tier);
	let record = s;
	if (started.id !== session!.id) {
		record = (await repo(env).updateObject(streamKey(stream.id), (fresh) => {
			fresh.provider = started.provider;
			fresh.sessionId = started.id;
			fresh.playbackUrl = started.playback_url;
		})) ?? s;
	}
	if (record.status === 'ended' || record.status === 'cancelled') {
		record = (await repo(env).updateObject(streamKey(stream.id), (fresh) => {
			fresh.status = 'scheduled';
			delete fresh.actualEndTime;
		})) ?? record;
	}
	return { stream: record, session: started, ingest: await sessionIngest(env, started) };
}

export async function streamEnd(env: StreamsEnv, stream: LiveStreamRecord, reason: string, now = Date.now()) {
	const session = stream.sessionId && env.SEARCH_DB ? await readSession(env.SEARCH_DB, stream.sessionId) : null;
	const ended = session ? await endSession(env, session, reason, now) : null;
	const record = await markStreamEnded(env, stream.id, ended, now);
	return { stream: record ?? stream, session: ended };
}

const lastPoll = tenantMap<string, number>();

/** Public/owner state; polls Bunny at most every 5 s per session per isolate. */
export async function streamState(env: StreamsEnv, stream: LiveStreamRecord, now = Date.now()) {
	let session = stream.sessionId && env.SEARCH_DB ? await readSession(env.SEARCH_DB, stream.sessionId) : null;
	if (session?.provider === 'bunny' && (session.status === 'provisioned' || session.status === 'live' || (session.status === 'ended' && !session.vod_ready_at))) {
		if (now - (lastPoll.get(session.id) ?? 0) > 5_000) {
			lastPoll.set(session.id, now);
			const before = session.status;
			session = await refreshBunnySession(env, session, now);
			if (before !== 'live' && session.status === 'live') await markStreamLive(env, stream.id, now);
		}
	}
	const fresh = session && session.status === 'live' && stream.status !== 'live' ? { ...stream, status: 'live' as const } : stream;
	const bitrate = session && env.SEARCH_DB ? await currentBitrateKbps(env.SEARCH_DB, session, now).catch(() => null) : null;
	return sessionState(fresh, session, now, bitrate);
}

/**
 * First segment / Bunny publishing: the stream is live (once), subscribers are told, unless it is private.
 * `session`: only while it is the stream's session, and written even when the record already says live (its index
 * row does not).
 */
export async function markStreamLive(env: StreamsEnv, streamId: string, now = Date.now(), session?: string): Promise<void> {
	let became = false;
	const updated = await repo(env).updateObject(streamKey(streamId), (fresh) => {
		if (streamIsRemoved(fresh) || (session && fresh.sessionId !== session)) return false;
		if (fresh.status === 'live') return !!session;
		fresh.status = 'live';
		// Live again after a held or rejected recording (VR9): the hold ends for this session only
		const review = (fresh as { review?: { status?: string } }).review;
		if (review && fresh.sessionId && !isReviewCleared(review)) (fresh as { liveAgainSessionId?: string }).liveAgainSessionId = fresh.sessionId;
		fresh.actualStartTime ??= new Date(now).toISOString();
		fresh.dateModified = new Date(now).toISOString();
		became = true;
		return true;
	});
	if (became && updated?.channelId && !(updated as { isPrivate?: boolean }).isPrivate) {
		try {
			const ownerId = await ownerOfRecord({ channels: env.channels }, updated);
			await announceLiveStarted(env as never, { id: streamId, channelId: updated.channelId, userId: ownerId ?? undefined, title: updated.title, madeForKids: (updated as { madeForKids?: boolean }).madeForKids });
		} catch (error) {
			logger.warn('[Live] Live-started announcement failed', { streamId, error: String(error) });
		}
	}
}

/**
 * Minute cron: streams whose session is on air while the lists do not show them live. The cron's own look at the
 * provider found the encoder (no page was open to do it), or the start could not be written or indexed.
 */
export async function showLiveSessions(env: StreamsEnv, now = Date.now()): Promise<number> {
	if (!env.SEARCH_DB) return 0;
	const { results } = await env.SEARCH_DB
		.prepare(
			`SELECT s.id, s.stream_id FROM live_sessions s JOIN ${LIVE_METADATA_TABLE} m ON m.stream_id = s.stream_id
			 WHERE s.status = 'live' AND m.status = 'scheduled' AND m.visibility IN ('public', 'private') ORDER BY s.created_at DESC LIMIT 20`,
		)
		.all<{ id: string; stream_id: string }>();
	for (const session of results ?? []) {
		// One that cannot be written waits for the next minute, and holds up no other
		await markStreamLive(env, session.stream_id, now, session.id).catch((error) => logger.error('[Live] A stream on air could not be marked live', { streamId: session.stream_id, error: error instanceof Error ? error.message : String(error) }));
	}
	return results?.length ?? 0;
}

export async function markStreamEnded(env: StreamsEnv, streamId: string, session: LiveSessionRow | null, now = Date.now()): Promise<LiveStreamRecord | null> {
	return repo(env).updateObject(streamKey(streamId), (fresh) => {
		if (session && fresh.sessionId && fresh.sessionId !== session.id) return false;
		fresh.status = 'ended';
		fresh.actualEndTime ??= new Date(now).toISOString();
		fresh.dateModified = new Date(now).toISOString();
		if (session?.vod_url) fresh.vodUrl = session.vod_url;
		return true;
	});
}

/** Ends the stream's session when it is still open (provisioned or live). */
export async function endOpenSession(env: StreamsEnv, stream: LiveStreamRecord, reason: string, now = Date.now()): Promise<void> {
	const session = stream.sessionId && env.SEARCH_DB ? await readSession(env.SEARCH_DB, stream.sessionId) : null;
	if (session && (session.status === 'provisioned' || session.status === 'live')) await endSession(env, session, reason, now);
}

/** Hidden or deleted by a moderator (or a suspension): nothing is provisioned for it, and it does not go on air. */
export const streamIsRemoved = (stream: object): boolean => {
	const { isHidden, isDeleted } = stream as { isHidden?: boolean; isDeleted?: boolean };
	return isHidden === true || isDeleted === true;
};

/**
 * Owner deletes a stream: a session still open (provisioned or live) is ended
 * first, so the provider stops ingest and the comparison keeps its rows; then
 * the record goes.
 */
export async function deleteStream(env: StreamsEnv, stream: LiveStreamRecord, now = Date.now()): Promise<void> {
	await endOpenSession(env, stream, 'deleted', now);
	// Not under a takedown: its evidence is still to be copied, and the case removes the files itself
	if (!stream.csamTakedown) await removeStreamThumbnails(env, stream.id);
	await repo(env).deleteObject(streamKey(stream.id));
}

/** Wires idle ends (cron) to the stream record. */
export function registerLiveStreamHooks(): void {
	setOnSessionEnded(async (env, session) => {
		const ended = env.SEARCH_DB ? await readSession(env.SEARCH_DB, session.id) : session;
		await markStreamEnded(env as StreamsEnv, session.stream_id, ended);
	});
	// The recording is checked after the stream (VR9): never before it airs
	setOnVodReady(async (env, session) => {
		await startLiveVodReview(env as unknown as LiveReviewEnv, session.stream_id, session);
	});
}
