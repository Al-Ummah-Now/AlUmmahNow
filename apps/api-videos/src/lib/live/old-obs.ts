/**
 * OBS with the settings Studio gave out before it sent MPEG-TS: they send the init file again with every piece, and
 * OBS's ffmpeg ends the output when that one request fails, so the stream stops when the internet drops. The creator
 * is told in Studio to set OBS up again.
 */
import { logger } from '../logger';
import type { LiveStreamState } from '@al-ummah/shared-types';
import type { LiveEnv } from './providers';

/** The one rendition the OBS settings name. Studio's ffmpeg command sends more of them, and recovers by itself. */
const OBS_RENDITION = '720';
/** An init file sent this long after the first piece was sent again; one piece takes about 2 s. */
const RESENT_AFTER_MS = 10_000;
/** Still being sent: no older than what counts as receiving. */
const RECENT_MS = 15_000;

/** What is noted with an init file: whether ffmpeg sent it (OBS's HTTPS output is ffmpeg; the apps and the relay are not). */
export const initSender = (request: Request): Record<string, string> => ({ sender: request.headers.get('user-agent')?.startsWith('Lavf/') ? 'ffmpeg' : 'other' });

export async function hasOldObsSettings(env: Pick<LiveEnv, 'SEARCH_DB' | 'LIVE_MEDIA'>, state: Pick<LiveStreamState, 'sessionId' | 'receiving' | 'startedAt'>, now = Date.now()): Promise<boolean> {
	if (!env.SEARCH_DB || !env.LIVE_MEDIA || !state.sessionId || !state.receiving || !state.startedAt) return false;
	try {
		const init = await env.LIVE_MEDIA.head(`live/${state.sessionId}/${OBS_RENDITION}/init.mp4`);
		if (init?.customMetadata?.sender !== 'ffmpeg') return false;
		const sent = init.uploaded.getTime();
		if (sent - Date.parse(state.startedAt) < RESENT_AFTER_MS || now - sent > RECENT_MS) return false;
		return !(await env.SEARCH_DB.prepare('SELECT 1 FROM live_segments WHERE session_id = ? AND rendition <> ? LIMIT 1').bind(state.sessionId, OBS_RENDITION).first());
	} catch (error) {
		// Only a hint: the state is answered without it
		logger.warn('[Live] Could not tell whether OBS has old settings', { sessionId: state.sessionId, error: error instanceof Error ? error.message : String(error) });
		return false;
	}
}
