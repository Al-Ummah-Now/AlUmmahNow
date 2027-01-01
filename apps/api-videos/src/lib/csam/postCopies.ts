/**
 * The files made from a post's pictures, kept and deleted with them:
 * - the site's share card of a picture (`/og/i/<base64url of its URL>.jpg`, apps/web app/og), stored in the
 *   videos bucket under `share-cards/<version>/i/<hash of the URL>/`;
 * - the cards drawn for the post itself (`cards/posts/<channelId>/<postId>[-pN].png`, lib/cards/publish.ts).
 */
import { cardImageKey } from '../cards/publish';
import { keysUnder, shareCardKeys } from '../media/share-cards';

export interface PostCopy {
	bucket: 'videos' | 'MEDIA_PRIVATE';
	key: string;
}

type CopiesEnv = { videos?: R2Bucket; MEDIA_PRIVATE?: R2Bucket };

/** The stored copies of these pictures and of the post's own cards. Reads by prefix, never the whole bucket. */
export async function postCopies(env: CopiesEnv, post: { channelId: string; postId?: string }, imageUrls: string[]): Promise<PostCopy[]> {
	const out: PostCopy[] = [];
	if (env.videos && imageUrls.length) {
		out.push(...(await shareCardKeys(env.videos, imageUrls)).map((key) => ({ bucket: 'videos' as const, key })));
	}
	if (env.MEDIA_PRIVATE && post.postId) {
		const own = cardImageKey(post.channelId, post.postId).replace(/\.png$/, '');
		const keys = await keysUnder(env.MEDIA_PRIVATE, own);
		// Not another card whose id starts the same
		out.push(...keys.filter((key) => /^(-p\d+)?\.png$/.test(key.slice(own.length))).map((key) => ({ bucket: 'MEDIA_PRIVATE' as const, key })));
	}
	return out;
}
