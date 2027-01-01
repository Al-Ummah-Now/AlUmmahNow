/**
 * Subscribers are not told about a video that shows no picture yet (docs/features/blur-women.md §The fully blurred version).
 * While women are blurred, the notice of a new video waits until its fully blurred version is there
 * (blur-veil.ts), and ten minutes at most. That it waits is kept in `global_settings`, so that a version made for a video
 * that came out long ago tells nobody. Told twice is told once: the processor has one notice a video.
 */
import { blurPlay, isMediaVideoId } from '@al-ummah/shared-types';
import { blurWomenOn } from '../blur-women';
import { logger } from '../logger';
import { isAnnounceable, tellSubscribers } from '../notification-events';
import R2Repository from '../r2Repo';

export const NOTICE_WAITS_SECONDS = 600;
const KIND = 'blur-notice';
const keyOf = (videoId: string) => `ops/blur-notices/${videoId}.json`;

interface NoticeEnv {
	videos?: R2Bucket;
	global_settings?: R2Bucket;
	PROCESSING_CHECK_QUEUE?: Queue;
}
type NoticeVideo = Parameters<typeof tellSubscribers>[1];

export function isNoticeMessage(body: unknown): body is { kind: typeof KIND; videoId: string } {
	const b = body as { kind?: unknown; videoId?: unknown } | null;
	return b?.kind === KIND && typeof b.videoId === 'string' && isMediaVideoId(b.videoId);
}

/** True: it waits. Never throws: where it can't wait it is told now, as a notice must not be lost. */
export async function holdNotice(env: NoticeEnv, videoId: string): Promise<boolean> {
	try {
		if (!env.videos || !env.global_settings || !env.PROCESSING_CHECK_QUEUE || !(await blurWomenOn(env))) return false;
		const video = await new R2Repository<NoticeVideo>(env.videos).getObject(videoId);
		if (!video || blurPlay(video as never).play !== 'wait') return false;
		await env.global_settings.put(keyOf(videoId), JSON.stringify({ at: new Date().toISOString() }), { httpMetadata: { contentType: 'application/json' } });
		await env.PROCESSING_CHECK_QUEUE.send({ kind: KIND, videoId }, { delaySeconds: NOTICE_WAITS_SECONDS });
		return true;
	} catch (error) {
		logger.warn('[BlurNotice] The notice of a new video could not wait', { videoId, error: String(error) });
		return false;
	}
}

/** Tells them if they still wait. Throws when it can't: the queue tries again. */
export async function releaseNotice(env: NoticeEnv, videoId: string): Promise<boolean> {
	if (!env.videos || !(await env.global_settings?.head(keyOf(videoId)))) return false;
	const video = await new R2Repository<NoticeVideo>(env.videos).getObject(videoId);
	// Made private or deleted meanwhile: when it comes out again, that tells them
	const tell = isAnnounceable(video);
	if (tell && !(await tellSubscribers(env as never, { ...video!, id: videoId }))) throw new Error('Subscriber fan-out could not be queued');
	await env.global_settings!.delete(keyOf(videoId));
	return tell;
}
