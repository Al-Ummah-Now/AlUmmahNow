/**
 * Admin-managed video categories (shared-types video-categories.ts).
 *
 * - `videoCategoriesMiddleware` refreshes this isolate's list from the search
 *   D1 at most once a minute, so explore, search, suggest, uploads and edits
 *   use the live list through the synchronous shared helpers.
 * - GET /api/categories: the viewers' list (retired ones flagged, so old videos
 *   still show their label), edge-cached. Empty, with `hidden: true`, while the
 *   Features page switch `videoCategories` is off; the installed Android viewer
 *   reads this one. `?list=all` always has every category, with the same
 *   `hidden`: Studio's pickers need them, and the web hides them from viewers.
 * - POST /internal/categories/invalidate: admin-api after a change; drops this
 *   isolate's list and the edge copy of this colo (other colos expire within
 *   a minute).
 * - `categoryRefusal` for writes: a video gets an active category, or keeps the
 *   (retired) one it already has.
 */
import type { Context, Next } from 'hono';
import {
	VIDEO_CATEGORY_CACHE_TTL_MS,
	categoryAssignability,
	getVideoCategories,
	invalidateVideoCategories,
	loadVideoCategories,
	type SearchDb,
	tenantCacheKey,
} from '@al-ummah/shared-types';
import { loadKidsRules } from './contentFlags';
import { viewerCategoriesOn } from './viewer-categories';

/** Kept apart by the switch, so a change never waits for the other state's copy to expire. */
const cacheKey = (hidden: boolean) => tenantCacheKey(`https://videos.internal/api/categories${hidden ? '?hidden=1' : ''}`);
const EDGE_MAX_AGE = Math.floor(VIDEO_CATEGORY_CACHE_TTL_MS / 1000);
/** Browsers and apps: with the switch's own 30 s, a change reaches them within a minute. */
const CLIENT_MAX_AGE = 30;

const listResponse = (body: string) =>
	new Response(body, { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': `public, max-age=${CLIENT_MAX_AGE}` } });

function searchDb(c: Context): SearchDb | null {
	return ((c.env as { SEARCH_DB?: SearchDb } | undefined)?.SEARCH_DB) ?? null;
}

function edgeCache(): Cache | null {
	return typeof caches !== 'undefined' ? (caches as unknown as { default?: Cache }).default ?? null : null;
}

/** These account-scoped reads use the category list only to know a video for kids, so only while its rules are on. */
const LIBRARY_READ = /^\/api\/(?:library\/(?:liked|watch-later)|watch-history(?:\/settings)?)\/?$/;

export async function videoCategoriesMiddleware(c: Context, next: Next) {
	await loadCategorySettings(c.env, c.req.method, c.req.path);
	return next();
}

/** The category list and the kids switch a request needs, each kept in this isolate for its own time. Never throws. */
export async function loadCategorySettings(env: unknown, method: string, path: string): Promise<void> {
	const db = (env as { SEARCH_DB?: SearchDb } | undefined)?.SEARCH_DB ?? null;
	if (method === 'GET' && LIBRARY_READ.test(path)) {
		if (await loadKidsRules(env)) await loadVideoCategories(db);
		return;
	}
	await Promise.all([loadVideoCategories(db), loadKidsRules(env)]);
}

export async function handleListCategories(c: Context) {
	const hidden = !(await viewerCategoriesOn(c.env));
	if (hidden && c.req.query('list') !== 'all') {
		return listResponse(JSON.stringify({ success: true, result: { categories: [], hidden } }));
	}
	const cache = edgeCache();
	const hit = cache ? await cache.match(cacheKey(hidden)).catch(() => undefined) : undefined;
	if (hit) return listResponse(await hit.text());
	await loadVideoCategories(searchDb(c));
	const categories = getVideoCategories().map((cat) => ({
		value: cat.value,
		label: cat.label,
		position: cat.position,
		retired: cat.retired,
		kids: cat.kids,
	}));
	const body = JSON.stringify({ success: true, result: { categories, hidden } });
	if (cache) {
		const copy = new Response(body, { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': `public, max-age=${EDGE_MAX_AGE}` } });
		const put = cache.put(cacheKey(hidden), copy).catch(() => undefined);
		const ctx = (c as unknown as { executionCtx?: { waitUntil(p: Promise<unknown>): void } }).executionCtx;
		try {
			ctx?.waitUntil(put);
		} catch {
			await put;
		}
	}
	return listResponse(body);
}

export async function handleInvalidateCategories(c: Context) {
	invalidateVideoCategories();
	const cache = edgeCache();
	await Promise.all([false, true].map((hidden) => cache?.delete(cacheKey(hidden)).catch(() => false)));
	await loadVideoCategories(searchDb(c), { force: true });
	return c.json({ success: true });
}

/**
 * A 400 response (`unknown_category` / `retired_category`) unless the value may
 * be set on this item (`current`: the category it already has); null when it may.
 */
export function categoryRefusal(c: Context, value: string | null | undefined, current?: string | null): Response | null {
	if (value === undefined || value === null || value === '') return null;
	const verdict = categoryAssignability(value, current ?? null);
	if (verdict === 'ok') return null;
	return c.json({ success: false, code: `${verdict}_category`, error: verdict === 'retired' ? 'This category is no longer available' : 'Unknown category' }, 400);
}
