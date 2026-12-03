/**
 * Analytics lake events (owner decision 2026-12-03 "Lake plan", wiki AUN-ANALYTICS-LAKE).
 *
 * Every analytics queue message the counters count (tracked views, watch-time reports,
 * retention reports, site visits, short link clicks) also becomes one or more flat lake
 * events. The lake keeps the raw events (gzip NDJSON in R2, lake/writer.ts); the hourly job
 * rebuilds exact totals from them, so these mappings apply exactly the same validation and
 * caps as the D1 counters (analytics-rollup.ts, site-visits.ts). A field the counters ignore
 * is never written here either.
 *
 * Privacy: no user id, IP, user agent or session id. A rank-qualified view carries only
 * `viewer_key`, a keyed hash that changes every UTC day and cannot be linked back once that
 * day's key is deleted (lake/viewer-keys.ts).
 */
import { isShortLinkClickEvent, isSiteVisitEvent, normalizeReferrerHost, MessageType } from '@al-ummah/shared-types';
import {
	MAX_WATCH_TIME_DELTA_SECONDS,
	isTrackedView,
	sanitizeRetentionBuckets,
	toUtcDay,
	trafficDimensions,
	viewDimensions,
	type ViewEventPayload,
} from '../lib/analytics-rollup';
import { SHORT_LINKS_ENTITY_ID, SITE_ENTITY_ID } from '../lib/site-visits';

/** Bumped when a field changes meaning; readers skip versions they do not know. */
export const LAKE_SCHEMA_VERSION = 1;

export type LakeEventType = 'view' | 'watch_time' | 'retention' | 'visit' | 'short_link';

export interface LakeEvent {
	v: typeof LAKE_SCHEMA_VERSION;
	/** Unique per counted event and stable across queue redeliveries (the queue message id, `:<n>` for batches) */
	event_id: string;
	type: LakeEventType;
	/** UTC day the counters count the event on (YYYY-MM-DD) */
	day: string;
	/** Event time (ISO) */
	ts: string;
	/** When the processor read it (ISO) */
	received_at: string;
	video_id?: string;
	channel_id?: string;
	/** Watched seconds (view: the optional watchTime of the view; watch_time: capped at 60 like the counters) */
	watch_s?: number;
	/** Retention buckets newly reached (sorted, unique) */
	retention_buckets?: number[];
	traffic?: string;
	referrer_host?: string;
	/** 'watch' | 'embed' */
	playback?: string;
	embed_origin?: string;
	autoplay?: boolean;
	surface?: string;
	device?: string;
	country?: string;
	campaign?: string;
	/** May count toward Popular/Trending (api-videos decided: never the owner, staff, test accounts, crawlers or autoplay) */
	rank_ok?: boolean;
	/** Daily keyed hash of the qualified viewer (only when rank_ok) */
	viewer_key?: string;
	/** visit / short_link: the site counter entity ('videos' | 'short-links') */
	site?: string;
	landing?: string;
	source?: string;
	link_type?: string;
}

/** The message types that carry lake events. */
export const LAKE_MESSAGE_TYPES: ReadonlySet<MessageType> = new Set([
	MessageType.VideoView,
	MessageType.VideoWatchTime,
	MessageType.VideoRetention,
	MessageType.ClientAnalyticsEvent,
]);

export interface LakeMessage {
	id?: unknown;
	type?: unknown;
	timestamp?: unknown;
	payload?: unknown;
}

/** Hashes a qualified viewer for its event day; null when the key is unavailable. */
export type ViewerHasher = (viewer: string, day: string) => Promise<string | null>;

const RANK_VIEWER = /^(u:[^\s]{1,128}|a:[0-9a-f]{16})$/;
const SURFACE = /^[a-z_]{2,12}$/;
const DEVICE = /^(phone|tablet|desktop|tv|unknown)$/;
const COUNTRY = /^[A-Z]{2}$/;
const CAMPAIGN = /^[a-z0-9._-]{1,40}$/;

function isoOf(value: unknown, fallback: string): string {
	if (typeof value === 'string' || typeof value === 'number') {
		const date = new Date(value);
		if (Number.isFinite(date.getTime())) return date.toISOString();
	}
	return fallback;
}

/** The request-origin fields the counters keep (same patterns as originIncrements). */
function origin(fields: { surface?: unknown; device?: unknown; country?: unknown; campaign?: unknown }): Partial<LakeEvent> {
	return {
		...(typeof fields.surface === 'string' && SURFACE.test(fields.surface) ? { surface: fields.surface } : {}),
		...(typeof fields.device === 'string' && DEVICE.test(fields.device) ? { device: fields.device } : {}),
		...(typeof fields.country === 'string' && COUNTRY.test(fields.country) ? { country: fields.country } : {}),
		...(typeof fields.campaign === 'string' && CAMPAIGN.test(fields.campaign) ? { campaign: fields.campaign } : {}),
	};
}

function messageTimestamp(message: LakeMessage): number | string {
	return typeof message.timestamp === 'number' || typeof message.timestamp === 'string' ? message.timestamp : Date.now();
}

/**
 * Pure apart from `hashViewer`: the lake events of one queue message (empty for messages the
 * counters do not count). `receivedAt` is the processor's clock.
 */
export async function lakeEventsOf(message: LakeMessage, receivedAt: string, hashViewer: ViewerHasher): Promise<LakeEvent[]> {
	if (!message || typeof message.id !== 'string' || !message.id) return [];
	const payload = (message.payload && typeof message.payload === 'object' ? message.payload : {}) as Record<string, unknown>;
	const at = messageTimestamp(message);
	const base = { v: LAKE_SCHEMA_VERSION, received_at: receivedAt } as const;

	switch (message.type) {
		case MessageType.VideoView: {
			const view = payload as ViewEventPayload & { rankViewer?: unknown };
			if (!isTrackedView(view)) return [];
			const eventTime = typeof view.timestamp === 'string' ? view.timestamp : at;
			const day = toUtcDay(eventTime);
			const rawWatch = typeof view.watchTime === 'number' ? view.watchTime : Number(view.watchTime) || 0;
			const watch = Number.isFinite(rawWatch) && rawWatch > 0 ? rawWatch : 0;
			const traffic = trafficDimensions(view);
			const playback = viewDimensions(view);
			const viewer = typeof view.rankViewer === 'string' && RANK_VIEWER.test(view.rankViewer) ? view.rankViewer : null;
			const viewerKey = viewer ? await hashViewer(viewer, day) : null;
			if (viewer && !viewerKey) throw new Error('viewer key unavailable');
			return [{
				...base,
				event_id: message.id,
				type: 'view',
				day,
				ts: isoOf(eventTime, receivedAt),
				video_id: view.videoId as string,
				...(typeof view.videoChannelId === 'string' && view.videoChannelId ? { channel_id: view.videoChannelId } : {}),
				...(watch > 0 ? { watch_s: watch } : {}),
				traffic: traffic.trafficSource ?? 'unknown',
				...(traffic.referrerHost ? { referrer_host: traffic.referrerHost } : {}),
				...(playback.source ? { playback: playback.source } : {}),
				...(playback.source === 'embed' ? { embed_origin: playback.embedOrigin || 'unknown' } : {}),
				autoplay: view.autoplay === true,
				...origin({ surface: view.originSurface, device: view.originDevice, country: view.originCountry, campaign: view.originCampaign }),
				rank_ok: !!viewerKey,
				...(viewerKey ? { viewer_key: viewerKey } : {}),
			}];
		}
		case MessageType.VideoWatchTime: {
			if (typeof payload.videoId !== 'string' || !payload.videoId) return [];
			const seconds = typeof payload.seconds === 'number' ? payload.seconds : Number(payload.seconds);
			if (!Number.isFinite(seconds) || seconds <= 0) return [];
			const eventTime = typeof payload.timestamp === 'string' ? payload.timestamp : at;
			return [{
				...base,
				event_id: message.id,
				type: 'watch_time',
				day: toUtcDay(eventTime),
				ts: isoOf(eventTime, receivedAt),
				video_id: payload.videoId,
				...(typeof payload.videoChannelId === 'string' && payload.videoChannelId ? { channel_id: payload.videoChannelId } : {}),
				watch_s: Math.min(seconds, MAX_WATCH_TIME_DELTA_SECONDS),
			}];
		}
		case MessageType.VideoRetention: {
			if (typeof payload.videoId !== 'string' || !payload.videoId) return [];
			const buckets = sanitizeRetentionBuckets(payload.buckets);
			if (!buckets) return [];
			const eventTime = typeof payload.timestamp === 'string' ? payload.timestamp : at;
			return [{
				...base,
				event_id: message.id,
				type: 'retention',
				day: toUtcDay(eventTime),
				ts: isoOf(eventTime, receivedAt),
				video_id: payload.videoId,
				retention_buckets: buckets,
			}];
		}
		case MessageType.ClientAnalyticsEvent: {
			const kind = payload.kind;
			if (kind !== 'visit' && kind !== 'short_link') return [];
			const received = String(payload.receivedAt ?? message.timestamp ?? '');
			// The counters count these on the day api-videos received the batch (site-visits.ts)
			const day = /^\d{4}-\d{2}-\d{2}/.test(received) ? received.slice(0, 10) : toUtcDay(undefined);
			const ts = isoOf(received, receivedAt);
			const events = Array.isArray(payload.events) ? payload.events.slice(0, 5) : [];
			const out: LakeEvent[] = [];
			events.forEach((event, index) => {
				if (kind === 'visit' && isSiteVisitEvent(event)) {
					const host = normalizeReferrerHost(event.referrerHost);
					out.push({
						...base,
						event_id: `${message.id}:${index}`,
						type: 'visit',
						day,
						ts,
						site: SITE_ENTITY_ID,
						landing: event.landing,
						source: event.source,
						...(host && event.source !== 'direct' ? { referrer_host: host } : {}),
						...origin(event),
					});
				}
				if (kind === 'short_link' && isShortLinkClickEvent(event)) {
					out.push({ ...base, event_id: `${message.id}:${index}`, type: 'short_link', day, ts, site: SHORT_LINKS_ENTITY_ID, link_type: event.type, source: event.source });
				}
			});
			return out;
		}
		default:
			return [];
	}
}
