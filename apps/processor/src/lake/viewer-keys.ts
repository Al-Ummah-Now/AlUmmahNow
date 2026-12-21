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
import { tenantMap } from '@al-ummah/shared-types';

export const VIEWER_KEY_PREFIX = 'keys/viewer/';
/** Day D's key is usable before D + this many days (00:00 UTC) and purged from then on. */
export const VIEWER_KEY_KEEP_DAYS = 3;
const DAY_MS = 86_400_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const fromBase64 = (text: string) => Uint8Array.from(atob(text.trim()), (c) => c.charCodeAt(0));

/** The live clock: viewer-key expiry is checked against it around every R2 call, not just the batch time. */
export type Clock = () => number;

/** Per-isolate cache of imported keys (a key never changes once stored); expired days are dropped. */
const cache = tenantMap<string, CryptoKey>();

/** For tests: forget the cached keys. */
export function clearViewerKeyCache(): void {
	cache.clear();
}

/**
 * Loads day D's key, creating it when missing. Null when the day's window closed before or while
 * the key was written: a create that crosses D+3 00:00 (a slow put, a batch stamped just before
 * midnight, a purge that ran in between) would leave a fresh key for a day whose events already
 * carry the old key's hashes, and the lifecycle backstop counts age from that upload. So the
 * deadline is checked on the live clock before the write and again after R2 returns, and a key
 * whose write crossed it is deleted.
 */
async function loadKey(bucket: LakeBucket, day: string, clock: Clock): Promise<CryptoKey | null> {
	const key = `${VIEWER_KEY_PREFIX}${day}`;
	let stored = await bucket.get(key);
	if (!stored) {
		if (!viewerKeyUsable(day, clock())) return null;
		const fresh = crypto.getRandomValues(new Uint8Array(32));
		// Create only: when another isolate stored its key first, this put does nothing and we read theirs
		await bucket.put(key, toBase64(fresh), { httpMetadata: { contentType: 'text/plain' }, onlyIf: { etagDoesNotMatch: '*' } });
		if (!viewerKeyUsable(day, clock())) {
			await bucket.delete(key);
			return null;
		}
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

/** A clock that starts at `now` and follows real time (in production `now` is Date.now(), so it is the live clock). */
export function clockFrom(now: number): Clock {
	const started = Date.now();
	return () => now + (Date.now() - started);
}

/** The day's HMAC key, or null when its window has closed (the key is gone on purpose). */
export async function viewerKeyFor(bucket: LakeBucket, day: string, clock: Clock = Date.now): Promise<CryptoKey | null> {
	const at = clock();
	for (const cached of cache.keys()) if (!viewerKeyUsable(cached, at)) cache.delete(cached);
	if (!viewerKeyUsable(day, at)) return null;
	const cached = cache.get(day);
	if (cached) return cached;
	const key = await loadKey(bucket, day, clock);
	if (!key || !viewerKeyUsable(day, clock())) return null;
	cache.set(day, key);
	return key;
}

/**
 * 32 hex characters (128 bits) of HMAC-SHA256(day key, viewer); null when the day is past its key
 * window by the batch time `now` or by the live clock (an expected, per-event outcome). Storage
 * faults throw.
 */
export async function hashViewer(bucket: LakeBucket, viewer: string, day: string, now = Date.now(), clock: Clock = clockFrom(now)): Promise<string | null> {
	if (!viewerKeyUsable(day, now)) return null;
	const key = await viewerKeyFor(bucket, day, clock);
	if (!key || !viewerKeyUsable(day, clock())) return null;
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
