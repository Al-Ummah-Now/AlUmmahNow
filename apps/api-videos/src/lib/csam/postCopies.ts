/**
 * The files made from a post's pictures, kept and deleted with them:
 * - the site's share card of a picture (`/og/i/<base64url of its URL>.jpg`, apps/web app/og), stored in the
 *   videos bucket under `share-cards/<version>/i/<hash of the URL>/`;
 * - the cards drawn for the post itself (`cards/posts/<channelId>/<postId>[-pN].png`, lib/cards/publish.ts).
 */
import { cardImageKey } from '../cards/publish';
import { sha256Hex } from './crypto';

export interface PostCopy {
	bucket: 'videos' | 'MEDIA_PRIVATE';
	key: string;
}

type CopiesEnv = { videos?: R2Bucket; MEDIA_PRIVATE?: R2Bucket };

/** The id of a picture's share card (as apps/web lib/share-card/layout.ts encodes it). */
export function shareCardId(imageUrl: string): string {
	let binary = '';
	for (const byte of new TextEncoder().encode(imageUrl)) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Where the site keeps the cards of one picture, below a card version (apps/web app/og: 12 bytes of the hash). */
const cardFolder = async (imageUrl: string) => `i/${(await sha256Hex(new TextEncoder().encode(`i:${shareCardId(imageUrl)}`))).slice(0, 24)}/`;

async function keysUnder(bucket: R2Bucket, prefix: string): Promise<string[]> {
	const keys: string[] = [];
	let cursor: string | undefined;
	do {
		const page = await bucket.list({ prefix, ...(cursor ? { cursor } : {}) });
		keys.push(...page.objects.map((o) => o.key));
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	return keys;
}

/** The stored copies of these pictures and of the post's own cards. Reads by prefix, never the whole bucket. */
export async function postCopies(env: CopiesEnv, post: { channelId: string; postId?: string }, imageUrls: string[]): Promise<PostCopy[]> {
	const out: PostCopy[] = [];
	if (env.videos && imageUrls.length) {
		// Every card version there has been
		const versions = (await env.videos.list({ prefix: 'share-cards/', delimiter: '/' })).delimitedPrefixes;
		for (const url of new Set(imageUrls)) {
			const folder = await cardFolder(url);
			for (const keys of await Promise.all(versions.map((version) => keysUnder(env.videos!, `${version}${folder}`)))) out.push(...keys.map((key) => ({ bucket: 'videos' as const, key })));
		}
	}
	if (env.MEDIA_PRIVATE && post.postId) {
		const own = cardImageKey(post.channelId, post.postId).replace(/\.png$/, '');
		const keys = await keysUnder(env.MEDIA_PRIVATE, own);
		// Not another card whose id starts the same
		out.push(...keys.filter((key) => /^(-p\d+)?\.png$/.test(key.slice(own.length))).map((key) => ({ bucket: 'MEDIA_PRIVATE' as const, key })));
	}
	return out;
}
