/**
 * Daily viewer keys of the analytics lake (design T10).
 *
 * A rank-qualified view keeps only HMAC-SHA256(<that day's random key>, <viewer>) in the lake.
 * Each UTC day gets its own random 256-bit key, created by whichever isolate needs it first
 * (a create-only conditional put, so concurrent isolates agree on one key). Keys are deleted
 * once the day is final (D+3, when late events stop being accepted): after that, the stored
 * hashes can no longer be linked to a member or to another day.
 */
import type { LakeBucket } from './bucket';

export const VIEWER_KEY_PREFIX = 'keys/viewer/';
/** Days a key is kept after its day (events arrive up to 72 h late). */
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

/** The day's HMAC key; refuses days already past the keep window (their key is gone on purpose). */
export function viewerKeyFor(bucket: LakeBucket, day: string, now = Date.now()): Promise<CryptoKey> {
	if (!DAY.test(day)) return Promise.reject(new Error(`invalid day ${day}`));
	if (Date.parse(`${day}T00:00:00Z`) < Math.floor(now / DAY_MS) * DAY_MS - VIEWER_KEY_KEEP_DAYS * DAY_MS) {
		return Promise.reject(new Error(`viewer key ${day} is past its keep window`));
	}
	let pending = cache.get(day);
	if (!pending) {
		pending = loadKey(bucket, day);
		cache.set(day, pending);
		pending.catch(() => cache.delete(day));
	}
	return pending;
}

/** 32 hex characters (128 bits) of HMAC-SHA256(day key, viewer). */
export async function hashViewer(bucket: LakeBucket, viewer: string, day: string, now = Date.now()): Promise<string> {
	const key = await viewerKeyFor(bucket, day, now);
	const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(viewer)));
	return Array.from(mac.subarray(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Deletes the keys of days past the keep window. Returns the days deleted. */
export async function purgeViewerKeys(bucket: LakeBucket, now = Date.now()): Promise<string[]> {
	const oldest = Math.floor(now / DAY_MS) * DAY_MS - VIEWER_KEY_KEEP_DAYS * DAY_MS;
	const listed = await bucket.list({ prefix: VIEWER_KEY_PREFIX, limit: 1000 });
	const expired = listed.objects
		.map((o) => o.key.slice(VIEWER_KEY_PREFIX.length))
		.filter((day) => DAY.test(day) && Date.parse(`${day}T00:00:00Z`) < oldest);
	if (expired.length) {
		await bucket.delete(expired.map((day) => `${VIEWER_KEY_PREFIX}${day}`));
		for (const day of expired) cache.delete(day);
	}
	return expired;
}
