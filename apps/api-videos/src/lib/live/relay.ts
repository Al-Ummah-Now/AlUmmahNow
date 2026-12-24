/**
 * RTMP for self-hosted live streams (#875). Cloudflare takes no RTMP, so a small relay of our own does
 * (services/rtmp-relay): encoder → RTMPS → relay → HTTPS PUT to the live edge (lib/live/edge.ts), which still decides
 * who may stream. LIVE_RTMP_URL is the relay's address (`rtmps://<host>/<app>`). Unset: there is no relay, and the
 * encoder settings are the HTTPS ones.
 */
import { reportNeedsAction, resolveNeedsAction, type ErrorReporterEnv, type ExecutionContextLike, type LiveIngest } from '@al-ummah/shared-types';
import { logger } from '../logger';

export interface RelayEnv {
	LIVE_RTMP_URL?: string;
	global_settings?: R2Bucket;
}

const ADDRESS = /^(rtmps?):\/\/([a-z0-9.-]+)(:\d{1,5})?\/([a-z0-9]{1,16})$/;

/** The relay's address, or null when this environment has none. A malformed one counts as none. */
export function rtmpServer(env: RelayEnv): string | null {
	const url = env.LIVE_RTMP_URL?.trim();
	if (!url) return null;
	if (ADDRESS.test(url)) return url;
	logger.error('[Live] LIVE_RTMP_URL is not rtmps://<host>/<app>; the HTTPS encoder settings are shown');
	return null;
}

/** What OBS asks for: a server, the same for every stream, and one stream key, which names the session and its key. */
export function rtmpIngest(server: string, sessionId: string, key: string): LiveIngest {
	const streamKey = `${sessionId}.${key}`;
	return {
		protocol: 'rtmp',
		url: server,
		streamKey,
		ffmpegExample: [
			'ffmpeg -re -i INPUT',
			'-c:v libx264 -preset veryfast -tune zerolatency -profile:v main -pix_fmt yuv420p -r 30 -g 60 -keyint_min 60 -sc_threshold 0 -b:v 4500k -maxrate 4500k -bufsize 9000k',
			'-c:a aac -b:a 128k -ar 48000 -ac 2',
			`-f flv "${server}/${streamKey}"`,
		].join(' \\\n  '),
	};
}

const STATE_KEY = 'ops/live-rtmp-relay.json';
const ACTION_KEY = 'live-rtmp-relay';
/** Failed checks in a row before an admin is told: one lost request or a restart is not an outage. */
export const RELAY_FAILURES = 3;

async function problemOf(server: string, fetchImpl: typeof fetch): Promise<string | null> {
	const [, , host, port] = ADDRESS.exec(server)!;
	try {
		// The RTMPS port also answers this one HTTPS request, so name, certificate, firewall and relay are all checked
		const res = await fetchImpl(`https://${host}${port ?? ''}/healthz`, { signal: AbortSignal.timeout(10_000), redirect: 'manual' });
		if (res.ok) return null;
		const body = (await res.json().catch(() => null)) as { problems?: unknown } | null;
		const problems = Array.isArray(body?.problems) ? body.problems.filter((p): p is string => typeof p === 'string').slice(0, 5).join(', ') : '';
		return problems || `HTTP ${res.status}`;
	} catch (error) {
		return error instanceof Error ? error.message.slice(0, 200) : 'no answer';
	}
}

/** Cron: an Errors page item while the relay does not work, resolved when it does again. Writes only on a change. */
export async function checkRelay(env: RelayEnv & ErrorReporterEnv, ctx?: ExecutionContextLike, fetchImpl: typeof fetch = fetch): Promise<'off' | 'ok' | 'failing' | 'down'> {
	const server = rtmpServer(env);
	if (!server?.startsWith('rtmps:') || !env.global_settings) return 'off';
	const stored = await env.global_settings.get(STATE_KEY);
	const failures = Number(((await stored?.json().catch(() => null)) as { failures?: number } | null)?.failures ?? 0);
	const problem = await problemOf(server, fetchImpl);
	const next = problem ? Math.min(failures + 1, RELAY_FAILURES) : 0;
	if (problem && next === RELAY_FAILURES && failures < RELAY_FAILURES) {
		logger.error('[Live] The RTMP relay does not work', { problem });
		reportNeedsAction('api-videos', env, ctx, {
			key: ACTION_KEY,
			source: 'processing',
			title: 'The RTMP relay for live streams does not work',
			message: `Creators cannot go live from OBS: ${problem}. See services/rtmp-relay/README.md, "When something is wrong".`,
			itemType: 'live_relay',
			itemId: 'rtmp',
		});
	}
	if (!problem && failures >= RELAY_FAILURES) resolveNeedsAction(env, ctx, ACTION_KEY);
	if (next !== failures) await env.global_settings.put(STATE_KEY, JSON.stringify({ failures: next }), { httpMetadata: { contentType: 'application/json' } });
	return !problem ? 'ok' : next >= RELAY_FAILURES ? 'down' : 'failing';
}
