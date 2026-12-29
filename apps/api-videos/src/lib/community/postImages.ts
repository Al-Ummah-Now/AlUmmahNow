import type { CommunityPost } from '@al-ummah/shared-types';

/** The image URLs a post shows (images, poll options, article cover & inline markdown images, link image), for the image gate. */
export function postImageUrls(post: Pick<CommunityPost, 'images' | 'poll' | 'article' | 'link'>): string[] {
	const images = (post.images ?? []).map((img) => (img as { url?: string }).url);
	const options = ((post as { poll?: { options?: Array<{ image?: { url?: string } | string }> } }).poll?.options ?? []).map((o) =>
		typeof o.image === 'string' ? o.image : o.image?.url,
	);
	const extra: Array<string | null | undefined> = [
		post.article?.cover?.url,
		post.article?.coverUrl,
		post.link?.image?.url,
	];
	if (typeof post.article?.body === 'string') {
		for (const m of post.article.body.matchAll(/^!\[[^\]\n]*\]\(\s*<?(https:\/\/[^\s)>]+)>?\s*\)$/gm)) {
			extra.push(m[1]);
		}
	}
	return [...new Set([...images, ...options, ...extra].filter((u): u is string => typeof u === 'string' && /^https:\/\//.test(u)))];
}
