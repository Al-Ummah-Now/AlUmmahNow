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
import { LAKE_SCHEMA_VERSION, type LakeEvent } from '@al-ummah/shared-types/analytics-lake';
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

export { LAKE_SCHEMA_VERSION, type LakeEvent, type LakeEventType } from '@al-ummah/shared-types/analytics-lake';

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

/** Hashes a qualified viewer for its event day; null when the day's key window has passed (storage faults throw). */
export type ViewerHasher = (viewer: string, day: string) => Promise<string | null>;

const RANK_VIEWER = /^(u:[^\s]{1,128}|a:[0-9a-f]{16})$/;
const SURFACE = /^[a-z_]{2,12}$/;
const DEVICE = /^(phone|tablet|desktop|tv|unknown)$/;
const COUNTRY = /^[A-Z]{2}$/;
const LANGUAGE = /^(en|ar)$/;
const CAMPAIGN = /^[a-z0-9._-]{1,40}$/;

/**
 * True for an IP address literal: anything with ':' or '[' (IPv6, or a port we never keep) or a
 * last label that is a number, decimal, octal or 0x-hex (dotted IPv4 and every other spelling the
 * URL parser accepts: 0x7f.0.0.1, 0177.0.0.1, 127.1, 2130706433); no real top-level domain is
 * numeric. Strict on purpose, for referrer hosts and embed origins: the lake never keeps an IP
 * (privacy, §3). Campaigns use campaignIsIp.
 */
export function isIpLiteral(host: string): boolean {
	if (/[:[\]]/.test(host)) return true;
	const last = host.replace(/\.$/, '').split('.').pop() ?? '';
	return /^(0x[0-9a-f]+|\d+)$/i.test(last);
}

/**
 * True when a campaign value would be an IP address as a URL host: it is parsed the way a browser
 * parses a host (WHATWG), and dropped only when that gives an IPv4 or IPv6 address. So 2026
 * (0.0.7.234), 0x (0.0.0.0) and 127.1 are dropped, while v1.2, launch.2 and spring-sale.v2, which
 * no URL parser takes as an IP, are kept.
 */
export function campaignIsIp(value: string): boolean {
	let host: string;
	try {
		host = new URL(`http://${value}`).hostname;
	} catch {
		return false; // not a valid host at all, so not an IP either
	}
	return host.startsWith('[') || /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}

/** A referrer host the lake may keep, or null. */
function safeHost(host: string | null | undefined): string | null {
	return host && !isIpLiteral(host) ? host : null;
}

/** An embed origin when its host is a name; 'unknown' for IP literals and anything unparsable. */
function safeEmbedOrigin(origin: string | null | undefined): string {
	if (!origin) return 'unknown';
	try {
		return isIpLiteral(new URL(origin).hostname) ? 'unknown' : origin;
	} catch {
		return 'unknown';
	}
}

function isoOf(value: unknown, fallback: string): string {
	if (typeof value === 'string' || typeof value === 'number') {
		const date = new Date(value);
		if (Number.isFinite(date.getTime())) return date.toISOString();
	}
	return fallback;
}

/** The request-origin fields the counters keep (same patterns as originIncrements). */
function origin(fields: { surface?: unknown; device?: unknown; country?: unknown; campaign?: unknown; language?: unknown }): Partial<LakeEvent> {
	return {
		...(typeof fields.surface === 'string' && SURFACE.test(fields.surface) ? { surface: fields.surface } : {}),
		...(typeof fields.device === 'string' && DEVICE.test(fields.device) ? { device: fields.device } : {}),
		...(typeof fields.country === 'string' && COUNTRY.test(fields.country) ? { country: fields.country } : {}),
		...(typeof fields.campaign === 'string' && CAMPAIGN.test(fields.campaign) && !campaignIsIp(fields.campaign) ? { campaign: fields.campaign } : {}),
		...(typeof fields.language === 'string' && LANGUAGE.test(fields.language) ? { language: fields.language } : {}),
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
			// null: the day is past its viewer-key window, so the view is kept but not rank-qualified
			const viewerKey = viewer ? await hashViewer(viewer, day) : null;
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
				...(safeHost(traffic.referrerHost) ? { referrer_host: traffic.referrerHost } : {}),
				...(playback.source ? { playback: playback.source } : {}),
				...(playback.source === 'embed' ? { embed_origin: safeEmbedOrigin(playback.embedOrigin) } : {}),
				autoplay: view.autoplay === true,
				...origin({ surface: view.originSurface, device: view.originDevice, country: view.originCountry, campaign: view.originCampaign, language: view.originLanguage }),
				rank_ok: !!viewerKey,
				...(viewerKey ? { viewer_key: viewerKey } : {}),
			}];
		}
		case MessageType.VideoWatchTime: {
			if (typeof payload.videoId !== 'string' || !payload.videoId) return [];
			const seconds = typeof payload.seconds === 'number' ? payload.seconds : Number(payload.seconds);
			if (!Number.isFinite(seconds) || seconds <= 0) return [];
			const eventTime = typeof payload.timestamp === 'string' ? payload.timestamp : at;
			// Retention buckets of the same flush: an event of their own, as when they come in their own message
			const buckets = payload.buckets === undefined ? null : sanitizeRetentionBuckets(payload.buckets);
			return [{
				...base,
				event_id: message.id,
				type: 'watch_time',
				day: toUtcDay(eventTime),
				ts: isoOf(eventTime, receivedAt),
				video_id: payload.videoId,
				...(typeof payload.videoChannelId === 'string' && payload.videoChannelId ? { channel_id: payload.videoChannelId } : {}),
				watch_s: Math.min(seconds, MAX_WATCH_TIME_DELTA_SECONDS),
			}, ...(buckets ? [{
				...base,
				event_id: `${message.id}:retention`,
				type: 'retention' as const,
				day: toUtcDay(eventTime),
				ts: isoOf(eventTime, receivedAt),
				video_id: payload.videoId,
				retention_buckets: buckets,
			}] : [])];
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
				if (kind === 'visit' && isSiteVisitEvent(event) && !event.automated) {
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
						...(host && safeHost(host) && event.source !== 'direct' ? { referrer_host: host } : {}),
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
