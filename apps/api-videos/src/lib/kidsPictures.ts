/**
 * The pictures the kids check looks at (apps/processor kids-check/job.ts): the thumbnail and the stills viewers' cards
 * and the thumbnail picker already have, as URLs that can be fetched now. Only this Worker can sign them.
 */
import type { VideoObject } from '@al-ummah/shared-types';
import { bunnyProvider } from './media/providers/bunny';
import type { ProviderVideo } from './media/providers/types';
import { thumbnailChoicesFor } from './media/thumbnail-choices';
import { fetchBunnyVideo } from './processing/loop';
import R2Repository from './r2Repo';
import { fetchableUrl, type ThumbnailRepairEnv } from './thumbnail/repair';
import { absoluteImageUrl } from './thumbnail/shape';

export interface KidsPictures {
	thumbnail: string | null;
	stills: string[];
}

export async function kidsPictures(env: ThumbnailRepairEnv & { videos: R2Bucket }, videoId: string): Promise<KidsPictures | null> {
	const video = await new R2Repository<VideoObject & { thumbnailPending?: boolean }>(env.videos).getObject(videoId);
	if (!video) return null;
	const bunny = bunnyProvider.record(video as ProviderVideo);
	const thumbnail = video.thumbnailPending === true && video.thumbnailType !== 'custom' ? null : absoluteImageUrl(video.thumbnailUrl);
	return {
		thumbnail: thumbnail ? await fetchableUrl(env, videoId, thumbnail, bunny?.ref ?? null) : null,
		stills: await thumbnailChoicesFor(env as never, video as ProviderVideo, undefined, async () => (bunny ? ((await fetchBunnyVideo(env, bunny.ref, video as never))?.thumbnailCount ?? 1) : 1)),
	};
}
