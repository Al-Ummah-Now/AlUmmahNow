import type { CommunityPost } from '@al-ummah/shared-types';
import { markdownImageUrls } from './postMedia';

type Pictured = Pick<CommunityPost, 'images' | 'slides' | 'poll' | 'quiz' | 'gif' | 'article' | 'link' | 'designedCard'>;
type Picture = { url?: string } | string | null | undefined;

/**
 * The URLs of the pictures a post shows, for the image gate: images, slides, poll and quiz options, a GIF, an article's
 * cover and the images its text draws (the page's own rule, postMedia.ts), a link's image. The slides of a designed
 * card are drawn by our server from text that is checked already.
 */
export function postImageUrls(post: Pictured): string[] {
	const options = [...(post.poll?.options ?? []), ...(post.quiz?.options ?? [])] as Array<{ image?: Picture }>;
	const shown: Picture[] = [
		...(post.images ?? []),
		...(post.designedCard ? [] : (post.slides ?? []).map((slide) => slide.image)),
		...options.map((option) => option.image),
		post.gif,
		post.article?.cover,
		post.article?.coverUrl,
		...(typeof post.article?.body === 'string' ? markdownImageUrls(post.article.body) : []),
		post.link?.image,
	];
	const urls = shown.map((picture) => (typeof picture === 'string' ? picture : picture?.url));
	return [...new Set(urls.filter((url): url is string => typeof url === 'string' && /^https:\/\//i.test(url)))];
}
