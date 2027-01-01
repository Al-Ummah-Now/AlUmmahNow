/**
 * What an app saves while uploaded pictures are shown as copies or grey (docs/features/blur-women.md §Uploaded
 * pictures): it sends back the addresses it was given, and the stored ones take their place.
 */
import { brandOfEnv } from '@al-ummah/tenancy';
import { channelDesignKeys, sitePageKey, siteSettingsKey } from '@al-ummah/shared-types';
import { MAX_BULK_VIDEOS } from '../bulkEdit';
import { withWaitingEdit } from '../review/post-edits';
import { addressesIn, greyIdOf, greyNamer, picturePath, picturesNamed, plainAddress, storedUrls, uploadedBy, type Json, type PictureEnv } from './picture-blur';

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

/** Edits many videos at once: `perVideo.<id>` is a video's own texts. What is written to all of them (`changes`) has no record. */
export const BULK_EDIT = /^\/api\/videos\/(?:bulk|bulk-update)$/;
/** Nothing is saved: the texts come back in the answer, and name their pictures as they were sent */
export const TRANSLATE = /^\/api\/translate$/;

/** A record that is edited, and where in the request its fields are */
interface Edited {
	record: Node;
	under: string[];
}

/** The records this request edits. Whether the person may change them is the endpoint's to say, after this. */
async function editedRecords(env: RecordsEnv, { userId, trusted, method, path }: Writer, body: Json, found: readonly { place: string[] }[]): Promise<Edited[]> {
	let places: [Bucket, string][] = [];
	if (!trusted && BULK_EDIT.test(path)) {
		const ids = [...new Set(found.flatMap(({ place }) => (place[0] === 'perVideo' && /^[A-Za-z0-9_-]{1,64}$/.test(place[1] ?? '') ? [place[1]!] : [])))];
		if (!userId || ids.length > MAX_BULK_VIDEOS) return [];
		return (await Promise.all(ids.map(async (id) => (await readRecords(env, [['videos', id]])).map((record) => ({ record, under: ['perVideo', id] }))))).flat();
	}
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
	return (await readRecords(env, places)).map((record) => ({ record, under: [] }));
}

async function readRecords(env: RecordsEnv, places: [Bucket, string][]): Promise<Node[]> {
	const records = await Promise.all(places.map(async ([bucket, key]) => {
		const record = (await (await env[bucket]?.get(key))?.json<Json>().catch(() => null)) ?? null;
		const post = bucket === 'community_posts' ? /^posts\/([^/]+)\/([^/]+)\.json$/.exec(key) : null;
		// Its editor is shown the edit that waits for a review
		return post && record ? ((await withWaitingEdit(env.community_posts, record as never, post[1]!, post[2]!)) as Json) : record;
	}));
	return records.flatMap((record) => {
		if (!record || typeof record !== 'object' || Array.isArray(record)) return Array.isArray(record) ? [record as unknown as Node] : [];
		const { waitingEdit, ...post } = record;
		return waitingEdit ? [waitingEdit as Node, post] : [record];
	});
}

/** Fields whose value is a picture's address, and nothing else */
const PICTURE = /(?:avatar|banner|cover|photo|picture|thumbnail|image|logo|favicon|gif|poster)s?(?:Url|Choices|Sizes)?$/i;
const LANGUAGE = /^[a-z]{2}$/;

/** What a field holds: `picture`, or its own name, the same in every language and place of a list. */
export function fieldKind(place: readonly string[]): string {
	const names = place.filter((name) => !/^\d+$/.test(name));
	let last = names.pop() ?? '';
	const above = names[names.length - 1] ?? '';
	if (last === 'url' || last === 'src' || /Sizes$/.test(above)) return PICTURE.test(above) ? 'picture' : `${above}.${last}`;
	if (LANGUAGE.test(last) && above) last = above;
	return PICTURE.test(last) ? 'picture' : last.replace(/Localized$/, '');
}

const at = (record: Json, place: readonly string[]): Json | undefined => place.reduce<Json | undefined>((node, key) => (node && typeof node === 'object' && !Array.isArray(node) ? (node as Node)[key] : undefined), record);

/** Of these names of grey pictures, the addresses in a record that they stand for, and the kinds of field that hold each. */
async function addressesNamed(env: RecordsEnv, record: Node, names: ReadonlySet<string>, nameOf: (id: string) => Promise<string>): Promise<Map<string, { url: string; kinds: Set<string> }>> {
	const found = new Map<string, { url: string; kinds: Set<string> }>();
	const brand = brandOfEnv(env);
	const known = new Map<string, string>();
	const look = async (stored: string, place: string[]): Promise<void> => {
		for (const id of new Set([greyIdOf(stored, brand, env.MEDIA_PUBLIC_HOST), plainAddress(stored)])) {
			const name = known.get(id) ?? (await nameOf(id));
			known.set(id, name);
			if (!names.has(name)) continue;
			const one = found.get(name) ?? { url: stored, kinds: new Set() };
			one.kinds.add(fieldKind(place));
			found.set(name, one);
		}
	};
	const walk = async (node: Json, place: string[]): Promise<void> => {
		if (typeof node === 'string') {
			if (!node.includes('/')) return;
			if (!/\s/.test(node) || picturePath(node, brand, env.MEDIA_PUBLIC_HOST)) await look(node, place);
			for (const { part } of addressesIn(node)) await look(part, place);
		} else if (node && typeof node === 'object') for (const [field, value] of Object.entries(node)) await walk(value as Json, [...place, field]);
	};
	await walk(record, []);
	return found;
}

/**
 * The body to save, or null to refuse it: an address that can't be told, or a picture that is neither in the record that
 * is saved nor uploaded by who saves. Kept as it was sent it would take the picture's place for good.
 *
 * Another person's picture goes back into a picture field, or into a text that held it already: any other text may end
 * in an address, a feed or a message, where nobody expects a picture.
 */
export async function storedPicturesInText(text: string, env: RecordsEnv, origin: string, writer: Writer): Promise<string | null> {
	// Some apps write "/" as "\/"
	if (!env.MEDIA_PUBLIC_HOST || !/\/pictures\\?\//.test(text) || TRANSLATE.test(writer.path)) return text;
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
	let edited: Edited[] = [];
	if (found.some(({ rev, named }) => named || !stored.has(rev) || !isMine(stored.get(rev)!))) edited = await editedRecords(env, writer, body, found);
	const names = new Set(found.flatMap((f) => f.named ?? []));
	const nameOf = names.size && edited.length ? await greyNamer(env) : null;
	const holding = await Promise.all(edited.map(async ({ record, under }) => {
		const held = new Map<string, Set<string>>();
		for (const { path, place } of picturesNamed(record, env, brand)) held.set(path, (held.get(path) ?? new Set()).add(fieldKind(place)));
		return { record, under, held, byName: nameOf ? await addressesNamed(env, record, names, nameOf) : new Map<string, { url: string; kinds: Set<string> }>() };
	}));
	for (const { holder, field, rev, named, part, place, listed } of found) {
		const records = holding.filter(({ under }) => under.every((name, i) => place[i] === name));
		const value = holder[field] as string;
		const kind = fieldKind(place);
		const fits = (kinds: ReadonlySet<string> | undefined) => !!kinds && (writer.trusted || (kind === 'picture' && value.startsWith(part) && !/\s/.test(value)) || (kind !== 'picture' && kinds.has(kind)));
		let url = named ? records.map(({ byName }) => byName.get(named)).find((one) => fits(one?.kinds))?.url : stored.get(rev);
		if (!named && url && !isMine(url) && !records.some(({ held }) => fits(held.get(pathOf(url!))))) return null;
		// A grey picture without a name (the key was away): only what stands at the very same place, and no list keeps its places
		if (!named && !url && !listed && !writer.trusted && value === part) {
			const before = records.map(({ record, under }) => at(record, place.slice(under.length))).find((value) => typeof value === 'string' && /^(?:https?:)?\/\/\S+$|^[^/\s]+\.[a-z]+\//i.test(value));
			url = before as string | undefined;
		}
		if (!url) return null;
		// The scheme goes with it; a rest that followed stays
		const to = url;
		holder[field] = value.replace(part, () => to);
	}
	return JSON.stringify(body);
}
