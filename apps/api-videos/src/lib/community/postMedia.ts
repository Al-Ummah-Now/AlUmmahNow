/**
 * The files a community post stored itself: every upload endpoint of a post (pictures, GIFs, link images,
 * imports) writes to its channel's folder on the image CDN, `/community-posts/<channelId>/`. A record can name
 * any URL, so a file outside that folder is never the post's.
 */
import { fileUnder, imagePathInRoot, imagePathOfUrl } from '../media/imageFiles';
import type { Brand } from '@al-ummah/tenancy';

/** The folder where a channel's post images are stored on Bunny (endpoints/community/upload-*.ts). */
export const postImageFolder = (channelId: string) => `/community-posts/${channelId}/`;

/**
 * The images a markdown text shows, `![alt](url)`: the only form the article page draws
 * (apps/web components/Community/types/PostMarkdown.tsx). Found from `](`, then back to the `]` before it, so the
 * time grows with the length only, and an alt text of any length is found.
 */
export function markdownImageUrls(text: string): string[] {
	const urls: string[] = [];
	for (const match of text.matchAll(/\]\(\s*<?(https?:\/\/[^\s)>]+)/gi)) {
		const start = match.index ? text.lastIndexOf(']', match.index - 1) + 1 : 0;
		if (text.slice(start, match.index).includes('![')) urls.push(match[1]!);
	}
	return urls;
}

/**
 * Every picture of a post, wherever the post names it (pictures, slides, an article's cover and the images in its
 * text, poll and quiz options, a GIF, a link's image): the file's path, and the URLs that name it as stored.
 */
export function postMediaUrls(post: unknown, channelId: string, brand: Brand): Map<string, string[]> {
	const found = new Map<string, string[]>();
	const folder = postImageFolder(channelId);
	const add = (url: string) => {
		const path = imagePathOfUrl(url, brand);
		if (!path || !fileUnder(imagePathInRoot(path), folder)) return;
		const urls = found.get(path) ?? [];
		if (!urls.includes(url)) found.set(path, [...urls, url]);
	};
	const walk = (node: unknown, depth: number): void => {
		if (depth > 6 || node == null) return;
		if (typeof node === 'string') {
			add(node);
			for (const url of markdownImageUrls(node)) add(url);
		} else if (typeof node === 'object') {
			for (const value of Object.values(node)) walk(value, depth + 1);
		}
	};
	walk(post, 0);
	return found;
}
