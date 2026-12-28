'use client';

/**
 * The tag field's lookups, straight from the browser to api-videos like the upload steps
 * (lib/api/upload-client.ts). They only ever help: a failure is an empty answer.
 */
import { MAX_TAGS, type TagCounterpart, type TagSuggestion, type VideoTagSuggestion } from '@al-ummah/shared-types';
import { callUploadApi } from '@/lib/api/upload-client';

async function ask<T>(method: 'GET' | 'POST', path: string, channelId: string, body?: unknown): Promise<T | null> {
  const res = (await callUploadApi<unknown>(
    { method, path: `/api/channels/${encodeURIComponent(channelId)}/${path}`, channelId, body },
    'Tag suggestions unavailable',
  )) as { success: boolean; data?: T };
  return res.success ? res.data ?? null : null;
}

/** The channel's own tags, then the glossary's terms; without `q`, the channel's most used. */
export async function getTagSuggestions(channelId: string, q = '', limit = 20): Promise<TagSuggestion[]> {
  const params = new URLSearchParams({ ...(q ? { q } : {}), limit: String(limit) });
  return (await ask<{ suggestions: TagSuggestion[] }>('GET', `tag-suggestions?${params}`, channelId))?.suggestions ?? [];
}

/** Tags from the video's own text; `pending`: the same request again brings more. */
export async function getTagsFromVideo(
  channelId: string,
  body: { videoId?: string; title?: { ar?: string; en?: string }; description?: { ar?: string; en?: string }; tags: string[] },
): Promise<{ status: 'done' | 'pending'; suggestions: VideoTagSuggestion[] } | null> {
  return ask('POST', 'tag-suggestions', channelId, body);
}

/** Each tag in the other language, where there is one. */
export async function getTagCounterparts(channelId: string, tags: string[]): Promise<TagCounterpart[]> {
  return (await ask<{ counterparts: TagCounterpart[] }>('POST', 'tag-counterparts', channelId, { tags: tags.slice(0, MAX_TAGS) }))?.counterparts ?? [];
}
