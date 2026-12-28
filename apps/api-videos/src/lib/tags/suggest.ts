/**
 * What the tag field offers while typing (docs/features/25-tag-suggestions.md): the channel's own
 * tags, most used first, then the shared glossary of Islamic terms.
 */
import {
	cleanTagList, ISLAMIC_GLOSSARY, normalizeSearchText, tagKey, tagLanguage, type SearchDb, type TagLanguage, type TagSuggestion,
} from '@al-ummah/shared-types';

/** Newest videos whose tags are counted: enough for any channel's habits, and a bounded read */
const VIDEOS_COUNTED = 2000;
/** Different spellings read back; the most used come first */
const TAGS_READ = 1000;

export interface ChannelTag {
	tag: string;
	count: number;
}

/**
 * Every tag of the channel's videos, most used first, spellings of one tag counted together under
 * the most used one. Private and draft videos count: only the channel's own editors read this. The
 * search index adds videos the suggestion rows don't hold yet.
 */
export async function readChannelTags(db: SearchDb, channelId: string): Promise<ChannelTag[]> {
	const { results = [] } = await db.prepare(
		`WITH videos AS (
		   SELECT video_id, json_extract(preview_json, '$.tags') AS tags FROM playlist_suggest_videos INDEXED BY idx_playlist_suggest_videos_channel
		    WHERE channel_id = ?1 ORDER BY indexed_at DESC LIMIT ${VIDEOS_COUNTED}
		 ), indexed AS (
		   SELECT id, json_extract(payload, '$.tags') AS tags FROM search_videos INDEXED BY idx_search_videos_channel_created
		    WHERE channel_id = ?1 ORDER BY created_at DESC LIMIT ${VIDEOS_COUNTED}
		 ), lists AS (
		   SELECT tags FROM videos UNION ALL SELECT tags FROM indexed WHERE id NOT IN (SELECT video_id FROM videos)
		 )
		 SELECT t.value AS tag, COUNT(*) AS n FROM lists, json_each(COALESCE(lists.tags, '[]')) AS t
		  WHERE t.type = 'text' GROUP BY t.value ORDER BY n DESC, t.value LIMIT ${TAGS_READ}`,
	).bind(channelId).all<{ tag: string; n: number }>();
	const byKey = new Map<string, ChannelTag>();
	for (const row of results) {
		// Tags saved before the shared rules may still hold a list or stray spaces
		for (const tag of cleanTagList([row.tag])) {
			const known = byKey.get(tagKey(tag));
			if (known) known.count += Number(row.n);
			else byKey.set(tagKey(tag), { tag, count: Number(row.n) });
		}
	}
	return [...byKey.values()].sort((a, b) => b.count - a.count);
}

/** `GET …/tag-suggestions`, for the channel's editors and the admin importer. */
export async function suggestWhileTyping(env: { SEARCH_DB?: unknown }, channelId: string, q: string, limit: number): Promise<TagSuggestion[]> {
	const channelTags = env.SEARCH_DB ? await readChannelTags(env.SEARCH_DB as SearchDb, channelId) : [];
	return pickTagSuggestions(channelTags, q, limit);
}

/** The language the API names for a tag; digits and symbols alone count as English. */
export const languageOf = (tag: string): TagLanguage => tagLanguage(tag) ?? 'en';

/** 0: starts with the words typed, 1: a later word does, 2: they are inside a word, null: no match. */
function matchRank(text: string, q: string): number | null {
	const at = text.indexOf(q);
	if (at < 0) return null;
	if (at === 0) return 0;
	return text.includes(` ${q}`) ? 1 : 2;
}

/** `q` ignores case, tashkeel and tatweel (and, as search does, alef and hamza forms). */
export function pickTagSuggestions(channelTags: readonly ChannelTag[], q: string, limit: number): TagSuggestion[] {
	const query = normalizeSearchText(q);
	// Only signs were typed: compare them as they are
	const fold = query ? normalizeSearchText : tagKey;
	const wanted = query || tagKey(q);
	if (!wanted) return channelTags.slice(0, limit).map(({ tag }) => ({ tag, language: languageOf(tag), source: 'channel' }));

	const ranked = (tags: Array<{ tag: string; source: TagSuggestion['source'] }>) => tags
		.map((item) => ({ ...item, rank: matchRank(fold(item.tag), wanted) }))
		.filter((item): item is typeof item & { rank: number } => item.rank !== null)
		.sort((a, b) => a.rank - b.rank);

	const out: TagSuggestion[] = [];
	const seen = new Set<string>();
	const add = (items: Array<{ tag: string; source: TagSuggestion['source'] }>) => {
		for (const { tag, source } of items) {
			if (out.length >= limit) return;
			if (seen.has(tagKey(tag))) continue;
			seen.add(tagKey(tag));
			out.push({ tag, language: languageOf(tag), source });
		}
	};
	add(ranked(channelTags.map(({ tag }) => ({ tag, source: 'channel' }))));
	// One spelling a term: the preferred one when it matches, else the spelling being typed
	add(ranked(ISLAMIC_GLOSSARY.flatMap((term) => {
		const form = [term.ar, term.en, ...(term.variants ?? [])].find((text) => matchRank(fold(text), wanted) !== null);
		return form ? [{ tag: form, source: 'glossary' as const }] : [];
	})));
	return out;
}
