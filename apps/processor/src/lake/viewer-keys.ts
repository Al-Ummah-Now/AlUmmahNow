/**
 * Daily viewer keys of the analytics lake (design T10).
 *
 * A rank-qualified view keeps only HMAC-SHA256(<that day's random key>, <viewer>) in the lake.
 * Each UTC day gets its own random 256-bit key, created by whichever isolate needs it first
 * (a create-only conditional put, so concurrent isolates agree on one key).
 *
 * Retention (wiki AUN-ANALYTICS-LAKE §3): day D's key is used until the end of D+2 UTC and deleted
 * by the first hourly purge from D+3 00:00 UTC, so it lives at most 72 hours plus one purge
 * interval. A bucket lifecycle rule on keys/viewer/ (3 days) is the backstop when purges fail.
 * A rank-qualified view that arrives after its day's key window is kept without a viewer key
 * (it still counts as a view, it is just not rank-qualified). After the purge the stored hashes
 * can no longer be linked to a member or to another day.
 */
import type { LakeBucket } from './bucket';

export const VIEWER_KEY_PREFIX = 'keys/viewer/';
/** Day D's key is usable before D + this many days (00:00 UTC) and purged from then on. */
export const VIEWER_KEY_KEEP_DAYS = 3;
const DAY_MS = 86_400_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const fromBase64 = (text: string) => Uint8Array.from(atob(text.trim()), (c) => c.charCodeAt(0));

/** Per-isolate cache of imported keys (a key never changes once stored). */
const cache = new Map<string, Promise<CryptoKey>>();

/** For tests: forget the cached keys. */
export function clearViewerKeyCache(): void {
	cache.clear();
}

async function loadKey(bucket: LakeBucket, day: string): Promise<CryptoKey> {
	const key = `${VIEWER_KEY_PREFIX}${day}`;
	let stored = await bucket.get(key);
	if (!stored) {
		const fresh = crypto.getRandomValues(new Uint8Array(32));
		// Create only: when another isolate stored its key first, this put does nothing and we read theirs
		await bucket.put(key, toBase64(fresh), { httpMetadata: { contentType: 'text/plain' }, onlyIf: { etagDoesNotMatch: '*' } });
		stored = await bucket.get(key);
		if (!stored) throw new Error(`viewer key ${day} was not stored`);
	}
	const raw = fromBase64(await stored.text());
	if (raw.length !== 32) throw new Error(`viewer key ${day} is malformed`);
	return crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}

/** True while day D's key may be used or created: before D+3 00:00 UTC (and the day is valid). */
export function viewerKeyUsable(day: string, now = Date.now()): boolean {
	return DAY.test(day) && now < Date.parse(`${day}T00:00:00Z`) + VIEWER_KEY_KEEP_DAYS * DAY_MS;
}

/** The day's HMAC key; refuses days past the keep window (their key is gone on purpose). */
export function viewerKeyFor(bucket: LakeBucket, day: string, now = Date.now()): Promise<CryptoKey> {
	if (!DAY.test(day)) return Promise.reject(new Error(`invalid day ${day}`));
	if (!viewerKeyUsable(day, now)) return Promise.reject(new Error(`viewer key ${day} is past its keep window`));
	let pending = cache.get(day);
	if (!pending) {
		pending = loadKey(bucket, day);
		cache.set(day, pending);
		pending.catch(() => cache.delete(day));
	}
	return pending;
}

/**
 * 32 hex characters (128 bits) of HMAC-SHA256(day key, viewer); null when the day is past its key
 * window (an expected, per-event outcome). Storage faults throw.
 */
export async function hashViewer(bucket: LakeBucket, viewer: string, day: string, now = Date.now()): Promise<string | null> {
	if (!viewerKeyUsable(day, now)) return null;
	const key = await viewerKeyFor(bucket, day, now);
	const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(viewer)));
	return Array.from(mac.subarray(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Deletes the keys of days past the keep window. Returns the days deleted. */
export async function purgeViewerKeys(bucket: LakeBucket, now = Date.now()): Promise<string[]> {
	const listed = await bucket.list({ prefix: VIEWER_KEY_PREFIX, limit: 1000 });
	const expired = listed.objects
		.map((o) => o.key.slice(VIEWER_KEY_PREFIX.length))
		.filter((day) => DAY.test(day) && !viewerKeyUsable(day, now));
	if (expired.length) {
		await bucket.delete(expired.map((day) => `${VIEWER_KEY_PREFIX}${day}`));
		for (const day of expired) cache.delete(day);
	}
	return expired;
}
