/**
 * Studio → Site → Domains for apps that sign in with a Bearer token (Windows and Linux Studio,
 * wiki AUN-SCHOLAR-SITES §4.2, E19 §13). The web site's server passes its Studio calls to admin-api
 * /internal/site-domains itself (apps/web app/api/studio/site-domains); these routes do the same for
 * the apps, which can't hold the internal key: the caller's own access token goes with the call, and
 * admin-api checks it and channel.edit again (through GET /internal/sites/:channelId/editor).
 *
 *   GET    /api/sites/channel/:channelId/domains                → { success, result: { domains, hosts, primaryHost, limit } }
 *   POST   /api/sites/channel/:channelId/domains                { host } → 201 { success, result: { domain } }
 *   POST   /api/sites/channel/:channelId/domains/:host/refresh  → { success, result: { domain } }
 *   DELETE /api/sites/channel/:channelId/domains/:host          → { success, result: { domains, hosts, primaryHost, limit } }
 *   PUT    /api/sites/channel/:channelId/primary                { host } → { success, result: { … } }
 *
 * admin-api's answer is passed on as it is, so a hidden feature stays 404 feature_off ("Hidden when off").
 */
import { FEATURE_OFF_BODY, normalizeSiteHost } from '@al-ummah/shared-types';
import { getCachedSecret } from '../env-helpers';
import { logger } from '../logger';
import { CHANNEL_ID } from './store';

export interface StudioDomainsEnv {
	ADMIN_API_URL?: string;
	INTERNAL_API_KEY?: unknown;
	[binding: string]: unknown;
}

export type DomainCall = { kind: 'list' } | { kind: 'add' } | { kind: 'primary' } | { kind: 'refresh'; host: string } | { kind: 'remove'; host: string };

const MAX_BODY_BYTES = 4 * 1024;
const UNSET = 'unset';

/** admin-api's path for a call, or null when the channel or host is not one. */
export function upstreamDomainsPath(channelId: string, call: DomainCall): string | null {
	if (!CHANNEL_ID.test(channelId)) return null;
	const base = `/internal/site-domains/${channelId}`;
	switch (call.kind) {
		case 'list':
		case 'add':
			return `${base}/domains`;
		case 'primary':
			return `${base}/primary`;
		case 'refresh':
		case 'remove': {
			const host = normalizeSiteHost(call.host);
			if (!host) return null;
			return `${base}/domains/${encodeURIComponent(host)}${call.kind === 'refresh' ? '/refresh' : ''}`;
		}
	}
}

/** `{ host }` with a plausible host name, re-serialised; null otherwise. */
export function hostBody(raw: string): string | null {
	if (raw.length > MAX_BODY_BYTES) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	const host = (parsed as { host?: unknown } | null)?.host;
	if (typeof host !== 'string' || host.length < 4 || host.length > 300 || /[\s"'<>\\]/.test(host)) return null;
	return JSON.stringify({ host });
}

/**
 * Sends a Studio domain call to admin-api with the internal key and the caller's Authorization
 * header, and answers admin-api's status and body. `body` is already checked.
 */
export async function forwardDomainsCall(
	env: StudioDomainsEnv,
	method: 'GET' | 'POST' | 'PUT' | 'DELETE',
	path: string,
	authorization: string,
	body: string | undefined,
	fetchImpl: typeof fetch = fetch,
): Promise<{ status: number; body: unknown }> {
	const base = (env.ADMIN_API_URL ?? '').replace(/\/$/, '');
	const key = (await getCachedSecret(env.INTERNAL_API_KEY, 'INTERNAL_API_KEY').catch(() => '')).trim();
	if (!base || !key || key === UNSET) {
		// Not wired here: own domains are hidden, answered quietly
		logger.error('[SiteDomains] ADMIN_API_URL or INTERNAL_API_KEY is not configured');
		return { status: 404, body: FEATURE_OFF_BODY };
	}
	try {
		const res = await fetchImpl(`${base}${path}`, {
			method,
			headers: { 'X-API-Key': key, Authorization: authorization, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
			body,
		});
		const payload = await res.json().catch(() => ({ success: false, code: 'unavailable' }));
		return { status: res.status, body: payload };
	} catch (error) {
		logger.error('[SiteDomains] admin-api unreachable', { error: error instanceof Error ? error.message : String(error) });
		return { status: 503, body: { success: false, code: 'unavailable' } };
	}
}
