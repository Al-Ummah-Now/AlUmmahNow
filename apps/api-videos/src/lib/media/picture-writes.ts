/**
 * What an app saves while uploaded pictures are shown as copies or grey (docs/features/blur-women.md §Uploaded
 * pictures): it sends back the addresses it was given, and the stored ones take their place.
 */
import { brandOfEnv } from '@al-ummah/tenancy';
import { picturePath, picturesNamed, storedUrls, uploadedBy, type Json, type PictureEnv } from './picture-blur';

type Node = { [key: string]: Json };

/** What answers show in place of a stored address, each naming the picture's row. What follows it in a text is not its. */
const SHOWN = /(https?:)?\/\/([^/?#\s"'<>()]+)\/(?:pub\/pictures\/([A-Za-z0-9_-]+)\/picture\.[a-z]+(?:\?p=([A-Za-z0-9_-]+))?|priv\/[^/?#\s]+\/pictures\/([A-Za-z0-9_-]+)\/clear\.[a-z]+)/g;

export interface Writer {
	userId?: string;
	/** Our own servers, which checked who asks: any picture */
	trusted: boolean;
	/** The parts of the request's address, and its channel: they name the record that is saved */
	ids: string[];
}

type RecordsEnv = PictureEnv & Partial<Record<'channels' | 'profiles' | 'playlists' | 'community_posts' | 'channel_sections' | 'channel_tabs', R2Bucket>>;

/** The records this request may be about. Whether the person may change them is the endpoint's to say, after this. */
async function recordsOf(env: RecordsEnv, { userId, ids }: Writer): Promise<Node[]> {
	const keys = ids.filter((id) => /^[A-Za-z0-9_-]{3,64}$/.test(id) && id !== 'api').slice(-6);
	const reads: [R2Bucket | undefined, string][] = [
		...(userId ? [[env.profiles, userId] as [R2Bucket | undefined, string]] : []),
		...keys.flatMap((id): [R2Bucket | undefined, string][] => [[env.videos, id], [env.videos, `livestream:${id}`], [env.channels, id], [env.playlists, id], [env.channel_sections, `design/${id}/images.json`]]),
		...keys.flatMap((channel) => keys.filter((id) => id !== channel).flatMap((id): [R2Bucket | undefined, string][] => [[env.community_posts, `posts/${channel}/${id}.json`], [env.channel_sections, `${channel}/${id}`], [env.channel_tabs, `${channel}/${id}`]])),
	];
	const records = await Promise.all(reads.map(async ([bucket, key]) => (await (await bucket?.get(key))?.json<Json>().catch(() => null)) ?? null));
	return records.filter((record): record is Node => !!record && typeof record === 'object');
}

const at = (record: Json, place: readonly string[]): Json | undefined => place.reduce<Json | undefined>((node, key) => (node && typeof node === 'object' ? (node as Node)[key] : undefined), record);

/**
 * The body to save, or null to refuse it: an address that can't be told, or a picture that is neither in the record that
 * is saved nor uploaded by who saves. Kept as it was sent it would take the picture's place for good.
 */
export async function storedPicturesInText(text: string, env: RecordsEnv, origin: string, writer: Writer): Promise<string | null> {
	// Some apps write "/" as "\/"
	if (!env.MEDIA_PUBLIC_HOST || !/\/pictures\\?\//.test(text)) return text;
	let body: Json;
	try {
		body = JSON.parse(text) as Json;
	} catch {
		// The endpoint refuses it in its own words
		return text;
	}
	const found: { holder: Node; field: string; rev: string; part: string; place: string[] }[] = [];
	const walk = (node: Json, place: string[]): void => {
		if (!node || typeof node !== 'object') return;
		for (const [field, value] of Object.entries(node)) {
			if (typeof value !== 'string') walk(value as Json, [...place, field]);
			else for (const [part, , host, shown, waiting, clear] of value.matchAll(SHOWN)) {
				if (host === env.MEDIA_PUBLIC_HOST) found.push({ holder: node as Node, field, rev: clear ?? waiting ?? shown!, part, place: [...place, field] });
			}
		}
	};
	walk(body, []);
	if (!found.length) return text;

	const brand = brandOfEnv(env);
	const stored = await storedUrls(env, found.map((f) => f.rev), env.MEDIA_PUBLIC_HOST, origin);
	const pathOf = (url: string) => picturePath(url, brand, env.MEDIA_PUBLIC_HOST) ?? '';
	const mine = writer.trusted ? null : await uploadedBy(env, writer.userId, [...stored.values()].map(pathOf));
	let records: Node[] | undefined;
	let held: Set<string> | undefined;
	for (const { holder, field, rev, part, place } of found) {
		const url = stored.get(rev);
		if (!url || (mine && !mine.has(pathOf(url)))) {
			records ??= await recordsOf(env, writer);
			held ??= new Set(records.flatMap((record) => picturesNamed(record, env, brand).map((named) => named.path)));
		}
		if (url) {
			if (mine && !mine.has(pathOf(url)) && !held!.has(pathOf(url))) return null;
			// The scheme goes with it; a rest that followed stays
			holder[field] = (holder[field] as string).replace(part, () => url);
			continue;
		}
		// The grey picture of one nobody checks (at another site), or whose row could not be read: what the record has there
		const before = holder[field] === part ? records!.map((record) => at(record, place)).find((value) => typeof value === 'string' && value) : undefined;
		if (!before) return null;
		holder[field] = before;
	}
	return JSON.stringify(body);
}
