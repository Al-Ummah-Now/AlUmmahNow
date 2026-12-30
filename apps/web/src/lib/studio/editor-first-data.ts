/**
 * What the video editor shows above the preview and used to ask for only in the browser: the collaborators,
 * the kids check and the stored category suggestion. Read with the page, they have their place from the
 * start: coming in later each pushed the preview, and its Play button, from under the finger.
 */
import { buildApiUrl } from '@/lib/api/api-client';
import { getServerAuthContext } from '@/lib/api/server-auth';
import type { CategorySuggestionView } from '@/lib/category-suggestion/form';
import type { VideoCollaborators } from '@/lib/collaborations/api';
import { apiSegment } from '@/lib/security/safe-input';
import { withinBudget } from '@/lib/ssr/first-data';
import type { CreatorKidsCheck, UserFeatures } from '@al-ummah/shared-types';

/** undefined: failed or slower than the page waits (lib/ssr/first-data.ts); the browser then asks, as before */
export interface EditorFirstData {
  collaborators?: VideoCollaborators;
  kidsCheck?: CreatorKidsCheck;
  categorySuggestion?: CategorySuggestionView;
}

export async function loadEditorFirstData(videoId: string, channelId: string, features: UserFeatures, fetchImpl: typeof fetch = fetch): Promise<EditorFirstData> {
  const auth = await getServerAuthContext().catch(() => null);
  if (!auth?.accessToken) return {};
  const headers = { Authorization: `Bearer ${auth.accessToken}`, channelId };
  const read = <T>(path: string): Promise<T | undefined> => withinBudget(async () => {
    const res = await fetchImpl(buildApiUrl(path), { headers, cache: 'no-store' });
    if (!res.ok) return undefined;
    const body = (await res.json()) as { data?: T; result?: T };
    return body.data ?? body.result;
  });
  const id = apiSegment(videoId);
  const [collaborators, kidsCheck, categorySuggestion] = await Promise.all([
    features.collaborations ? read<VideoCollaborators>(`/api/videos/${id}/collaborators`) : undefined,
    read<CreatorKidsCheck>(`/api/videos/${id}/kids-check`),
    features.aiCategorySuggest ? read<CategorySuggestionView>(`/api/videos/category-suggestions?videoId=${encodeURIComponent(videoId)}`) : undefined,
  ]);
  return { collaborators, kidsCheck, categorySuggestion };
}
