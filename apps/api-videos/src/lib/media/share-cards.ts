import { SHARE_CARDS_ROOT, shareCardFolder, shareCardId } from '@al-ummah/shared-types';

export async function keysUnder(bucket: R2Bucket, prefix: string): Promise<string[]> {
	const keys: string[] = [];
	let cursor: string | undefined;
	do {
		const page = await bucket.list({ prefix, ...(cursor ? { cursor } : {}) });
		keys.push(...page.objects.map((o) => o.key));
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	return keys;
}

/** The site's share cards made from these pictures (`/og/i/<base64url of its URL>.jpg`), in every card version there has been. */
export async function shareCardKeys(videos: R2Bucket, imageUrls: Iterable<string>): Promise<string[]> {
	const versions = (await videos.list({ prefix: SHARE_CARDS_ROOT, delimiter: '/' })).delimitedPrefixes;
	const keys: string[] = [];
	for (const url of new Set(imageUrls)) {
		const folder = await shareCardFolder('i', shareCardId(url));
		for (const found of await Promise.all(versions.map((version) => keysUnder(videos, `${version}${folder}`)))) keys.push(...found);
	}
	return keys;
}
