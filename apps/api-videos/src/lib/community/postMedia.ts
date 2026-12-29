/**
 * The files a community post stored itself: every upload endpoint of a post (pictures, GIFs, link images,
 * imports) writes to its channel's folder on the image CDN, `/community-posts/<channelId>/`. A record can name
 * any URL, so a file outside that folder is never the post's.
 */
import { fileUnder, imagePathOfUrl } from '../media/imageFiles';
import type { Brand } from '@al-ummah/tenancy';

/** The folder where a channel's post images are stored on Bunny (endpoints/community/upload-*.ts). */
export const postImageFolder = (channelId: string) => `/community-posts/${channelId}/`;

/** An image in markdown: `![alt](url)`, also `![alt](<url> "title")`. */
const MARKDOWN_IMAGE = /!\[[^\]]*\]\(\s*<?([^\s)>]+)/g;

/**
 * Every picture of a post, wherever the post names it (pictures, slides, an article's cover and the images in its
 * text, poll and quiz options, a GIF, a link's image): the file's path, and the URLs that name it as stored.
 */
export function postMediaUrls(post: unknown, channelId: string, brand: Brand): Map<string, string[]> {
	const found = new Map<string, string[]>();
	const folder = postImageFolder(channelId);
	const add = (url: string) => {
		const path = imagePathOfUrl(url, brand);
		if (!path || !fileUnder(path, folder)) return;
		const urls = found.get(path) ?? [];
		if (!urls.includes(url)) found.set(path, [...urls, url]);
	};
	const walk = (node: unknown, depth: number): void => {
		if (depth > 6 || node == null) return;
		if (typeof node === 'string') {
			add(node);
			for (const match of node.matchAll(MARKDOWN_IMAGE)) add(match[1]!);
		} else if (typeof node === 'object') {
			for (const value of Object.values(node)) walk(value, depth + 1);
		}
	};
	walk(post, 0);
	return found;
}
