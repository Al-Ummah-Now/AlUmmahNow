/**
 * Live sessions: assignment with failover, start, end and the VOD, and the
 * state Studio and the watch page poll. Provider-neutral: callers never branch
 * on the provider (lib/live/providers.ts holds the differences).
 */
import {
	assignLiveProvider,
	otherLiveProvider,
	type LiveAssignment,
	type LiveIngest,
	type LiveProviderId,
	type LiveProviderUsage,
	type LiveRefusalCode,
	type LiveRoutingSettings,
	type LiveStreamState,
} from '@al-ummah/shared-types';
import { reportNeedsAction, tierAllowsLive } from '@al-ummah/shared-types';
import { ownerOfRecord } from '../channelAccess';
import { readAssignment, readTier } from '../creatorTiers';
import { liveUsage } from './tier-gate';
import { logger } from '../logger';
import { LIVE_ADAPTERS, LiveProviderError, type LiveEnv } from './providers';
import { vodReady } from './vod-ready';
import {
	insertSession,
	nextAssignSeq,
	readChannelOverride,
	readLiveRouting,
	readSession,
	readUsage,
	recordEvent,
	updateSession,
	type LiveSessionRow,
} from './store';
import { finalizeSelfHosted } from './finalize';

export class LiveRefusedError extends Error {
	constructor(readonly code: LiveRefusalCode, readonly reasons: unknown) {
		super(code);
	}
}

const db = (env: LiveEnv) => {
	if (!env.SEARCH_DB) throw new LiveProviderError('selfhosted', 'not_configured', 'SEARCH_DB is not bound');
	return env.SEARCH_DB;
};

export async function providerUsage(env: LiveEnv, settings: LiveRoutingSettings, now = Date.now()): Promise<Record<LiveProviderId, LiveProviderUsage>> {
	const [usage, bunny, selfhosted] = await Promise.all([
		readUsage(db(env), settings, now),
		LIVE_ADAPTERS.bunny.available(env),
		LIVE_ADAPTERS.selfhosted.available(env),
	]);
	return { bunny: { ...usage.bunny, available: bunny }, selfhosted: { ...usage.selfhosted, available: selfhosted } };
}

/** The tier holder a new session counts against and how long it may stay live (lib/live/tier-gate.ts). */
export interface SessionTier {
	ownerId?: string | null;
	limitMinutes?: number | null;
}

export interface NewSession {
	session: LiveSessionRow;
	assignment: LiveAssignment;
}

/**
 * Assigns a provider and provisions a session for a stream. When the provider
 * fails to provision and fallback is on, the other provider (if it may take
 * streams) is tried and the failover recorded on the session and in events.
 */
export async function provisionSession(
	env: LiveEnv,
	stream: { id: string; title: string; userId?: string | null; channelId?: string | null; providerMove?: LiveProviderId | null; isTest?: boolean },
	now = Date.now(),
	tier: SessionTier = {},
): Promise<NewSession> {
	const d1 = db(env);
	const settings = await readLiveRouting(d1, now);
	const [usage, override, seq] = await Promise.all([
		providerUsage(env, settings, now),
		readChannelOverride(d1, stream.channelId),
		nextAssignSeq(d1),
	]);
	const result = assignLiveProvider({ settings, usage, channelOverride: override, streamMove: stream.providerMove ?? null, seq, now: new Date(now).toISOString() });
	if ('code' in result) {
		logger.warn('[Live] No provider may take a new stream', { streamId: stream.id, code: result.code, reasons: result.reasons });
		throw new LiveRefusedError(result.code, result.reasons);
	}
	const assignment = result.assignment;
	const lowLatency = settings.selfhosted.lowLatency;
	const tryProvision = async (provider: LiveProviderId) => {
		const sessionId = crypto.randomUUID();
		// Bunny files the recording in a collection. An unreadable owner leaves it unfiled.
		const ownerId = provider === 'bunny' && env.channels ? await ownerOfRecord({ channels: env.channels }, stream).catch((error) => {
			logger.warn('[Live] Could not resolve the recording owner', { streamId: stream.id, error: String(error) });
			return null;
		}) : null;
		const provisioned = await LIVE_ADAPTERS[provider].provision(env, {
			streamId: stream.id,
			sessionId,
			title: stream.title,
			lowLatency,
			recordVod: provider === 'selfhosted' ? settings.selfhosted.recordVod : true,
			channelId: stream.channelId ?? null,
			ownerId,
		});
		return { sessionId, provisioned };
	};
	let provider = assignment.provider;
	let made: Awaited<ReturnType<typeof tryProvision>>;
	try {
		made = await tryProvision(provider);
	} catch (error) {
		const code = error instanceof LiveProviderError ? error.code : 'error';
		const other = otherLiveProvider(provider);
		const otherOk = settings.fallback && settings.providers[other].enabled && !settings.providers[other].draining && usage[other].available;
		logger.warn('[Live] Provider failed to provision', { streamId: stream.id, provider, code, fallback: otherOk ? other : null });
		if (!otherOk) throw error;
		made = await tryProvision(other);
		assignment.failover = { from: provider, error: code };
		assignment.reason = 'failover';
		provider = other;
		assignment.provider = other;
	}
	const session = {
		id: made.sessionId,
		stream_id: stream.id,
		channel_id: stream.channelId ?? null,
		provider,
		provider_ref: made.provisioned.providerRef,
		reason: assignment.reason,
		preferred: assignment.preferred,
		seq: assignment.seq,
		failover_from: assignment.failover?.from ?? null,
		failover_error: assignment.failover?.error ?? null,
		low_latency: lowLatency && provider === 'selfhosted' ? 1 : 0,
		is_test: stream.isTest ? 1 : 0,
		created_at: now,
		playback_url: made.provisioned.playbackUrl,
		owner_id: tier.ownerId ?? null,
		limit_minutes: tier.limitMinutes ?? null,
	};
	await insertSession(d1, session);
	await recordEvent(d1, { sessionId: session.id, provider, kind: 'assigned', at: now, detail: assignment });
	if (assignment.failover) await recordEvent(d1, { sessionId: session.id, provider, kind: 'failover', at: now, detail: assignment.failover });
	return { session: (await readSession(d1, session.id))!, assignment };
}

/** Owner: the encoder settings of a session. */
export async function sessionIngest(env: LiveEnv, session: LiveSessionRow, opts: { httpsHls?: boolean } = {}): Promise<LiveIngest> {
	return LIVE_ADAPTERS[session.provider].ingest(env, session, opts);
}

/**
 * Owner pressed "Go live": tells the provider to accept ingest. A Bunny start
 * failure with fallback on re-provisions the stream on self-hosted (the
 * encoder settings change; Studio shows the new ones).
 */
export async function startSession(
	env: LiveEnv,
	session: LiveSessionRow,
	stream: { id: string; title: string; userId?: string | null; channelId?: string | null },
	now = Date.now(),
	tier: SessionTier = {},
): Promise<LiveSessionRow> {
	const d1 = db(env);
	try {
		await LIVE_ADAPTERS[session.provider].start(env, session);
		// The limit is worked out again at Go live: hours used since the session was provisioned count
		await updateSession(d1, session.id, { start_requested_at: now, ...('limitMinutes' in tier ? { limit_minutes: tier.limitMinutes ?? null } : {}) }, ['provisioned', 'live']);
		return (await readSession(d1, session.id))!;
	} catch (error) {
		const code = error instanceof LiveProviderError ? error.code : 'error';
		await recordEvent(d1, { sessionId: session.id, provider: session.provider, kind: 'start_failed', at: now, detail: { code } });
		const settings = await readLiveRouting(d1, now);
		if (!settings.fallback) throw error;
		await updateSession(d1, session.id, { status: 'failed', error: code, ended_at: now, end_reason: 'start_failed' });
		const next = await provisionSession(env, { ...stream, providerMove: otherLiveProvider(session.provider) }, now, { ownerId: tier.ownerId ?? session.owner_id ?? null, limitMinutes: 'limitMinutes' in tier ? tier.limitMinutes : session.limit_minutes ?? null });
		await d1
			.prepare("UPDATE live_sessions SET reason = 'failover', failover_from = ?, failover_error = ? WHERE id = ?")
			.bind(session.provider, code, next.session.id)
			.run();
		await recordEvent(d1, { sessionId: next.session.id, provider: next.session.provider, kind: 'failover', at: now, detail: { from: session.provider, error: code, stage: 'start' } });
		await LIVE_ADAPTERS[next.session.provider].start(env, next.session);
		await updateSession(d1, next.session.id, { start_requested_at: now });
		return (await readSession(d1, next.session.id))!;
	}
}

/** Ends a session (owner, idle timeout or admin). Idempotent. */
export async function endSession(env: LiveEnv, session: LiveSessionRow, reason: string, now = Date.now()): Promise<LiveSessionRow> {
	const d1 = db(env);
	if (session.status === 'ended' || session.status === 'failed') return session;
	const claimed = await updateSession(d1, session.id, { status: 'ended', ended_at: now, end_reason: reason }, ['provisioned', 'live']);
	if (!claimed) return (await readSession(d1, session.id))!;
	await recordEvent(d1, { sessionId: session.id, provider: session.provider, kind: 'ended', at: now, detail: { reason } });
	try {
		if (session.provider === 'selfhosted') {
			const settings = await readLiveRouting(d1, now);
			await finalizeSelfHosted(env, session, { recordVod: settings.selfhosted.recordVod, now });
		} else {
			const out = await LIVE_ADAPTERS.bunny.stop(env, session);
			if (out.vodUrl) await updateSession(d1, session.id, { vod_url: out.vodUrl });
		}
	} catch (error) {
		const code = error instanceof LiveProviderError ? error.code : error instanceof Error ? error.message.slice(0, 200) : 'error';
		logger.error('[Live] Ending the session at the provider failed', { sessionId: session.id, provider: session.provider, code });
		await updateSession(d1, session.id, { error: code });
		await recordEvent(d1, { sessionId: session.id, provider: session.provider, kind: 'error', at: now, detail: { stage: 'stop', code } });
	}
	return (await readSession(d1, session.id))!;
}

/**
 * A session ended on our side whose provider stop failed (endSession records the error and moves
 * on) is stopped at the provider again; throws while the provider still refuses, so a caller that
 * must know the old ingest key is dead (a channel move) retries. Self-hosted ingest checks the
 * session status, so an ended self-hosted session is already closed.
 */
export async function ensureProviderStopped(env: LiveEnv, session: LiveSessionRow): Promise<void> {
	if (session.status !== 'ended' || !session.error || session.provider !== 'bunny') return;
	await LIVE_ADAPTERS.bunny.stop(env, session);
	await updateSession(db(env), session.id, { error: null });
}

const RECEIVING_WINDOW_MS = 15_000;

/**
 * Bunny sessions: poll the provider (connect time, bitrate, viewers) and mark
 * the session live when it publishes; record VOD readiness after the end.
 * Called by the state endpoint (throttled per session) and the minute cron.
 */
export async function refreshBunnySession(env: LiveEnv, session: LiveSessionRow, now = Date.now()): Promise<LiveSessionRow> {
	const d1 = db(env);
	try {
		if (session.status === 'ended' && !session.vod_ready_at && LIVE_ADAPTERS.bunny.vodReady) {
			if (await LIVE_ADAPTERS.bunny.vodReady(env, session)) {
				await updateSession(d1, session.id, { vod_ready_at: now });
				await recordEvent(d1, { sessionId: session.id, provider: 'bunny', kind: 'vod_ready', at: now, value: now - (session.ended_at ?? now) });
				const ready = await readSession(d1, session.id);
				if (ready?.vod_url) await vodReady(env, ready);
			}
			return (await readSession(d1, session.id))!;
		}
		if (session.status !== 'provisioned' && session.status !== 'live') return session;
		const st = await LIVE_ADAPTERS.bunny.status(env, session);
		if (!st) return session;
		const set: Partial<LiveSessionRow> = {};
		if (st.receiving) {
			if (!session.ingest_connected_at) set.ingest_connected_at = st.startedAt ?? now;
			if (!session.first_segment_at) set.first_segment_at = now;
			set.last_segment_at = now;
			if (session.status === 'provisioned') set.status = 'live';
		}
		if (st.viewers != null) set.peak_viewers = Math.max(session.peak_viewers, st.viewers);
		if (st.viewerSeconds != null) set.viewer_seconds = st.viewerSeconds;
		if (Object.keys(set).length) await updateSession(d1, session.id, set);
		if (st.bitrateKbps != null) await recordEvent(d1, { sessionId: session.id, provider: 'bunny', kind: 'bitrate', at: now, value: st.bitrateKbps });
	} catch (error) {
		logger.warn('[Live] Bunny status poll failed', { sessionId: session.id, error: error instanceof Error ? error.message : String(error) });
	}
	return (await readSession(d1, session.id))!;
}

export function sessionState(stream: { id: string; status: string }, session: LiveSessionRow | null, now = Date.now(), bitrateKbps: number | null = null): LiveStreamState {
	return {
		streamId: stream.id,
		sessionId: session?.id ?? null,
		status: (stream.status as LiveStreamState['status']) ?? 'scheduled',
		sessionStatus: session?.status ?? null,
		receiving: !!session && session.status === 'live' && !!session.last_segment_at && now - session.last_segment_at < RECEIVING_WINDOW_MS,
		playbackUrl: session && (session.status === 'live' || session.status === 'provisioned') ? session.playback_url : null,
		vodUrl: session?.vod_ready_at ? session.vod_url : null,
		startedAt: session?.first_segment_at ? new Date(session.first_segment_at).toISOString() : null,
		endedAt: session?.ended_at ? new Date(session.ended_at).toISOString() : null,
		bitrateKbps,
	};
}

/**
 * The encoder's current bitrate: self-hosted from the top rendition's segments
 * of the last 30 s (bytes / media seconds), Bunny from its last bitrate poll.
 */
export async function currentBitrateKbps(db: D1Database, session: LiveSessionRow, now = Date.now()): Promise<number | null> {
	if (session.status !== 'live') return null;
	if (session.provider === 'bunny') {
		const row = await db.prepare("SELECT value FROM live_events WHERE session_id = ? AND kind = 'bitrate' ORDER BY at DESC LIMIT 1").bind(session.id).first<{ value: number }>();
		return row?.value != null ? Math.round(row.value) : null;
	}
	const { results } = await db
		.prepare('SELECT rendition, SUM(bytes) AS bytes, SUM(duration) AS seconds FROM live_segments WHERE session_id = ? AND received_at > ? AND bytes > 0 AND duration > 0 GROUP BY rendition')
		.bind(session.id, now - 30_000)
		.all<{ rendition: string; bytes: number; seconds: number }>();
	const rates = (results ?? []).filter((r) => r.seconds > 0).map((r) => (r.bytes * 8) / r.seconds / 1000);
	return rates.length ? Math.round(Math.max(...rates)) : null;
}

/**
 * Minute cron: end self-hosted sessions whose encoder went quiet (idle
 * timeout) and poll live Bunny sessions. Bounded per run.
 */
export async function sweepLiveSessions(env: LiveEnv, now = Date.now()): Promise<{ idleEnded: number; bunnyPolled: number; limitEnded: number }> {
	if (!env.SEARCH_DB) return { idleEnded: 0, bunnyPolled: 0, limitEnded: 0 };
	const d1 = env.SEARCH_DB;
	const settings = await readLiveRouting(d1, now);
	const idleBefore = now - settings.selfhosted.idleTimeoutSec * 1000;
	// Never-connected sessions are kept 6 h (a creator may set up the encoder well before going live).
	const { results: idle } = await d1
		.prepare(
			"SELECT * FROM live_sessions WHERE provider = 'selfhosted' AND ((status = 'live' AND last_segment_at < ?) OR (status = 'provisioned' AND created_at < ?)) LIMIT 20",
		)
		.bind(idleBefore, now - 6 * 3_600_000)
		.all<LiveSessionRow>();
	let idleEnded = 0;
	for (const s of idle ?? []) {
		await endSession(env, s, s.status === 'live' ? 'idle_timeout' : 'never_started', now);
		await onSessionEnded?.(env, s);
		idleEnded++;
	}
	const { results: bunny } = await d1
		.prepare("SELECT * FROM live_sessions WHERE provider = 'bunny' AND (status IN ('provisioned', 'live') OR (status = 'ended' AND vod_ready_at IS NULL AND ended_at > ?)) ORDER BY created_at DESC LIMIT 20")
		.bind(now - 6 * 3_600_000)
		.all<LiveSessionRow>();
	for (const s of bunny ?? []) await refreshBunnySession(env, s, now);
	const limitEnded = await endOverTierLimit(env, now);
	return { idleEnded, bunnyPolled: (bunny ?? []).length, limitEnded };
}

/**
 * The creator tier's limits, enforced by the sweep (every 5 min) for sessions
 * provisioned under a limited tier (`limit_minutes` set; Unlimited and super
 * admins have none):
 *   - a session past its own limit (longest stream, or the month left when it started);
 *   - owner-wide, because the self-hosted edge goes live on the first segment
 *     whether or not Go live was pressed and two starts can race: more streams
 *     live than the tier allows at once (the newest ones end), the month's
 *     hours used by all of them together, or a tier that no longer includes live.
 * Ends with reason 'tier_limit'; a provider that does not stop flags the Errors page.
 */
export async function endOverTierLimit(env: LiveEnv, now = Date.now()): Promise<number> {
	const d1 = db(env);
	const ended = new Set<string>();
	const end = async (s: LiveSessionRow, why: string) => {
		if (ended.has(s.id)) return;
		ended.add(s.id);
		const after = await endSession(env, s, 'tier_limit', now);
		await onSessionEnded?.(env, s);
		logger.info('[Live] Ended at the creator tier limit', { sessionId: s.id, streamId: s.stream_id, ownerId: s.owner_id ?? null, limitMinutes: s.limit_minutes, why });
		if (after.error) {
			reportNeedsAction('api-videos', env as never, undefined, {
				key: `live-tier-stop:${s.id}`,
				source: 'processing',
				title: 'A live stream past its tier limit did not stop at the provider',
				message: `Session ${s.id} (${s.provider}) was ended at its creator tier limit (${why}), but stopping it at the provider failed (${after.error}). Stop it on the Live streaming page.`,
				itemType: 'live_session',
				itemId: s.id,
				itemUrl: '/live-streaming/sessions',
				extra: { sessionId: s.id, streamId: s.stream_id, provider: s.provider, why, error: after.error },
			});
		}
	};

	const { results: overLength } = await d1
		.prepare(
			"SELECT * FROM live_sessions WHERE status = 'live' AND limit_minutes IS NOT NULL AND first_segment_at IS NOT NULL AND first_segment_at + limit_minutes * 60000 <= ? LIMIT 20",
		)
		.bind(now)
		.all<LiveSessionRow>();
	for (const s of overLength ?? []) await end(s, 'longest stream');

	// Every owner with a limited stream live, a page at a time (keyset on owner_id), so none is skipped
	const owners: string[] = [];
	for (let after = ''; ; ) {
		const { results: page } = await d1
			.prepare("SELECT DISTINCT owner_id FROM live_sessions WHERE status = 'live' AND limit_minutes IS NOT NULL AND owner_id IS NOT NULL AND owner_id > ? ORDER BY owner_id LIMIT 100")
			.bind(after)
			.all<{ owner_id: string }>();
		for (const r of page ?? []) owners.push(r.owner_id);
		if (!page || page.length < 100) break;
		after = page[page.length - 1].owner_id;
	}
	for (const ownerId of owners) {
		// The stored tier only (never resolveCreator: without the owner's roles it would drop a super admin's row)
		const assignment = await readAssignment(d1, ownerId);
		const tier = assignment ? await readTier(d1, assignment.tierId) : null;
		if (tier?.unlimited) continue;
		const { results } = await d1
			.prepare("SELECT * FROM live_sessions WHERE status = 'live' AND owner_id = ? ORDER BY COALESCE(first_segment_at, created_at) ASC, id ASC")
			.bind(ownerId)
			.all<LiveSessionRow>();
		const live = (results ?? []).filter((s) => !ended.has(s.id));
		if (!live.length) continue;
		if (!tier || !tierAllowsLive(tier)) {
			for (const s of live) await end(s, 'tier without live');
			continue;
		}
		if ((await liveUsage(d1, ownerId, now)).usedMinutes >= tier.liveHoursMonth * 60) {
			for (const s of live) await end(s, 'month hours used');
			continue;
		}
		for (const s of live.slice(tier.liveMaxConcurrent)) await end(s, 'streams at once');
	}
	return ended.size;
}

/** Hook set by the API layer so an idle end also ends the stream record (lib/live/streams.ts). */
// tenant-safe: code, registered at start
let onSessionEnded: ((env: LiveEnv, session: LiveSessionRow) => Promise<void>) | null = null;
export function setOnSessionEnded(fn: typeof onSessionEnded): void {
	onSessionEnded = fn;
}
