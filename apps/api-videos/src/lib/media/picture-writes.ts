/**
 * What an app saves while uploaded pictures are shown as copies or grey (docs/features/blur-women.md §Uploaded
 * pictures): it sends back the addresses it was given, and the stored ones take their place.
 */
import { brandOfEnv } from '@al-ummah/tenancy';
import { channelDesignKeys, sitePageKey, siteSettingsKey } from '@al-ummah/shared-types';
import { greyIdOf, greyNamer, IN_TEXT, picturePath, picturesNamed, plainAddress, storedUrls, uploadedBy, type Json, type PictureEnv } from './picture-blur';

type Node = { [key: string]: Json };

/** What answers show in place of a stored address, each naming the picture's row (`?n=`: the address itself). What follows it in a text is not its. */
const SHOWN = /(https?:)?\/\/([^/?#\s"'<>()]+)\/(?:pub\/pictures\/([A-Za-z0-9_-]+)\/picture\.[a-z]+(?:\?(p|n)=([A-Za-z0-9_-]+))?|priv\/[^/?#\s]+\/pictures\/([A-Za-z0-9_-]+)\/clear\.[a-z]+)/g;

export interface Writer {
	userId?: string;
	/** Our own servers, which checked who asks: any picture */
	trusted: boolean;
	method: string;
	path: string;
}

type Bucket = 'videos' | 'channels' | 'profiles' | 'playlists' | 'community_posts' | 'channel_sections' | 'channel_tabs';
type RecordsEnv = PictureEnv & Partial<Record<Bucket, R2Bucket>>;

const ID = '([A-Za-z0-9_-]{1,64})';
/**
 * The requests that edit a record in which pictures are kept, and where it is. Only its own pictures are put back besides
 * the writer's uploads, so a request that makes something new (a comment, a message, a post), or that is not here, has none.
 */
export const EDITS: [RegExp, (userId: string, ...ids: string[]) => [Bucket, string][], method?: 'POST'][] = [
	[/^\/api\/profile(?:\/public)?$/, (userId) => [['profiles', userId]]],
	[new RegExp(`^/api/videos/${ID}$`), (_, id) => [['videos', id!]]],
	[new RegExp(`^/api/live-streams/${ID}$`), (_, id) => [['videos', `livestream:${id}`]]],
	[new RegExp(`^/api/playlists/${ID}$`), (_, id) => [['playlists', id!]]],
	[new RegExp(`^/api/channels/${ID}$`), (_, id) => [['channels', id!]]],
	[new RegExp(`^/api/channels/${ID}/tabs$`), (_, id) => [['channel_tabs', `channel-tabs/${id}`]]],
	[new RegExp(`^/api/channels/${ID}/sections/${ID}$`), (_, id, section) => [['channel_sections', `${id}/${section}`]]],
	[new RegExp(`^/api/channels/${ID}/design/draft$`), (_, id) => [['channel_sections', channelDesignKeys.draft(id!)], ['channel_sections', channelDesignKeys.images(id!)]]],
	[new RegExp(`^/api/sites/channel/${ID}$`), (_, id) => [['channel_sections', siteSettingsKey(id!)]]],
	[new RegExp(`^/api/sites/channel/${ID}/preview$`), (_, id) => [['channel_sections', siteSettingsKey(id!)]], 'POST'],
	[new RegExp(`^/api/sites/channel/${ID}/pages/${ID}$`), (_, id, page) => [['channel_sections', sitePageKey(id!, page!)]]],
	[new RegExp(`^/api/community/channels/${ID}/posts/${ID}$`), (_, id, post) => [['community_posts', `posts/${id}/${post}.json`]]],
];

/** The record this request edits. Whether the person may change it is the endpoint's to say, after this. */
async function editedRecords(env: RecordsEnv, { userId, trusted, method, path }: Writer): Promise<Node[]> {
	let places: [Bucket, string][] = [];
	if (trusted) {
		// Ours name the record in their address, in more ways; whose it is was checked before
		const ids = path.split('/').filter((id) => /^[A-Za-z0-9_-]{3,64}$/.test(id)).slice(-4);
		places = ids.flatMap((id): [Bucket, string][] => [['videos', id], ['videos', `livestream:${id}`], ['channels', id], ['profiles', id], ['playlists', id], ...ids.map((post): [Bucket, string] => ['community_posts', `posts/${id}/${post}.json`])]);
	} else {
		for (const [route, where, by] of EDITS) {
			const match = (by ? method === by : method === 'PUT' || method === 'PATCH') && route.exec(path.replace(/\/$/, ''));
			if (match && userId) places = where(userId, ...match.slice(1));
		}
	}
	const records = await Promise.all(places.map(async ([bucket, key]) => (await (await env[bucket]?.get(key))?.json<Json>().catch(() => null)) ?? null));
	return records.filter((record): record is Node => !!record && typeof record === 'object');
}

const at = (record: Json, place: readonly string[]): Json | undefined => place.reduce<Json | undefined>((node, key) => (node && typeof node === 'object' && !Array.isArray(node) ? (node as Node)[key] : undefined), record);

/** Of these names of grey pictures, the addresses in the records that they stand for. */
async function addressesNamed(env: RecordsEnv, records: Node[], names: ReadonlySet<string>): Promise<Map<string, string>> {
	const found = new Map<string, string>();
	const nameOf = names.size ? await greyNamer(env) : null;
	if (!nameOf) return found;
	const brand = brandOfEnv(env);
	const tried = new Set<string>();
	const look = async (stored: string): Promise<void> => {
		for (const id of [greyIdOf(stored, brand, env.MEDIA_PUBLIC_HOST), plainAddress(stored)]) {
			if (tried.has(id)) continue;
			tried.add(id);
			const name = await nameOf(id);
			if (names.has(name)) found.set(name, stored);
		}
	};
	const walk = async (node: Json): Promise<void> => {
		if (found.size === names.size) return;
		if (typeof node === 'string') {
			if (!node.includes('/')) return;
			if (!/\s/.test(node) || picturePath(node, brand, env.MEDIA_PUBLIC_HOST)) await look(node);
			for (const [part] of node.matchAll(IN_TEXT)) await look(part);
		} else if (node && typeof node === 'object') for (const value of Object.values(node)) await walk(value as Json);
	};
	for (const record of records) await walk(record);
	return found;
}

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
	const found: { holder: Node; field: string; rev: string; named?: string; part: string; place: string[]; listed: boolean }[] = [];
	const walk = (node: Json, place: string[], inList: boolean): void => {
		if (!node || typeof node !== 'object') return;
		const listed = inList || Array.isArray(node);
		for (const [field, value] of Object.entries(node)) {
			if (typeof value !== 'string') walk(value as Json, [...place, field], listed);
			else for (const [part, , host, shown, by, name, clear] of value.matchAll(SHOWN)) {
				if (host === env.MEDIA_PUBLIC_HOST) found.push({ holder: node as Node, field, rev: clear ?? (by === 'p' ? name! : shown!), named: by === 'n' ? name : undefined, part, place: [...place, field], listed });
			}
		}
	};
	walk(body, [], false);
	if (!found.length) return text;

	const brand = brandOfEnv(env);
	const stored = await storedUrls(env, found.map((f) => f.rev), env.MEDIA_PUBLIC_HOST, origin);
	const pathOf = (url: string) => picturePath(url, brand, env.MEDIA_PUBLIC_HOST) ?? '';
	const mine = writer.trusted ? null : await uploadedBy(env, writer.userId, [...stored.values()].map(pathOf));
	const isMine = (url: string) => !mine || mine.has(pathOf(url));
	let records: Node[] = [];
	if (found.some(({ rev, named }) => named || !stored.has(rev) || !isMine(stored.get(rev)!))) records = await editedRecords(env, writer);
	const held = new Set(records.flatMap((record) => picturesNamed(record, env, brand).map((one) => one.path)));
	const byName = await addressesNamed(env, records, new Set(found.flatMap((f) => f.named ?? [])));
	for (const { holder, field, rev, named, part, place, listed } of found) {
		let url = named ? byName.get(named) : stored.get(rev);
		if (!named && url && !isMine(url) && !held.has(pathOf(url))) return null;
		// A grey picture without a name (the key was away): only what stands at the very same place, and no list keeps its places
		if (!named && !url && !listed && !writer.trusted && holder[field] === part) {
			const before = records.map((record) => at(record, place)).find((value) => typeof value === 'string' && /^(?:https?:)?\/\/\S+$|^[^/\s]+\.[a-z]+\//i.test(value));
			url = before as string | undefined;
		}
		if (!url) return null;
		// The scheme goes with it; a rest that followed stays
		const to = url;
		holder[field] = (holder[field] as string).replace(part, () => to);
	}
	return JSON.stringify(body);
}
