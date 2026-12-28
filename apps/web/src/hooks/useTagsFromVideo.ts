'use client';

/**
 * "From this video": tags for the text in the form and the video's captions. Asked after a pause in
 * typing; while the server's AI step works the same request is sent again every 3 seconds, for a
 * minute at most, then it stops quietly. Never blocks the form: any failure means nothing more.
 */
import { useEffect, useRef, useState } from 'react';
import { tagKey, tagLanguage, type VideoTagSuggestion } from '@al-ummah/shared-types';
import { getTagsFromVideo } from '@/lib/api/tag-client';
import { logger } from '@/lib/logger-client';

export const FROM_VIDEO_PAUSE_MS = 1200;
/** An answer faster than this is not announced: a line that comes and goes moves nothing and tells nothing */
export const FROM_VIDEO_SAY_MS = 500;
export const FROM_VIDEO_REPEAT_MS = 3000;
export const FROM_VIDEO_MAX_REPEATS = 20;

type Localized = { ar?: string; en?: string };
export interface TagSourceVideo {
  /** An existing video: its captions are read too */
  videoId?: string;
  title?: Localized;
  description?: Localized;
}

/** A form with one title for both languages. */
export const byLanguage = (text: string): Localized => ({ [tagLanguage(text) ?? 'en']: text });

const written = (text?: Localized): Localized | undefined => {
  const kept = Object.entries(text ?? {}).filter(([, value]) => value?.trim());
  return kept.length ? Object.fromEntries(kept) : undefined;
};

export function useTagsFromVideo(channelId: string | null | undefined, video: TagSourceVideo | undefined, tags: readonly string[]): { found: VideoTagSuggestion[]; looking: boolean; /** The first answer is in, or there is nothing to ask */ settled: boolean } {
  const [found, setFound] = useState<VideoTagSuggestion[]>([]);
  const [looking, setLooking] = useState(false);
  const [answered, setAnswered] = useState(false);
  const title = written(video?.title);
  const description = written(video?.description);
  // With a video, an emptied box is sent as empty: the server must not read the stored text instead
  const key = channelId && video && (video.videoId || title || description)
    ? JSON.stringify(video.videoId ? { videoId: video.videoId, title: title ?? {}, description: description ?? {} } : { title, description })
    : '';
  const latestTags = useRef(tags);
  latestTags.current = tags;

  useEffect(() => {
    if (!key || !channelId) {
      setFound([]);
      setLooking(false);
      return;
    }
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    let say: ReturnType<typeof setTimeout> | undefined;
    const ask = async (repeat: number) => {
      if (repeat === 0) say = setTimeout(() => setLooking(true), FROM_VIDEO_SAY_MS);
      try {
        const answer = await getTagsFromVideo(channelId, { ...(JSON.parse(key) as TagSourceVideo), tags: [...latestTags.current] });
        if (!current) return;
        const next = answer?.suggestions ?? [];
        setAnswered(true);
        // More of the same answer goes after what is there: nothing moves under a finger
        setFound((prev) => {
          if (repeat === 0) return next;
          const seen = new Set(prev.map((s) => tagKey(s.tag)));
          return [...prev, ...next.filter((s) => !seen.has(tagKey(s.tag)))];
        });
        if (answer?.status === 'pending' && repeat < FROM_VIDEO_MAX_REPEATS) {
          timer = setTimeout(() => void ask(repeat + 1), FROM_VIDEO_REPEAT_MS);
          return;
        }
      } catch (error) {
        logger.debug('[TagField] No tags from the video', { error });
        if (!current) return;
        setAnswered(true);
      }
      clearTimeout(say);
      setLooking(false);
    };
    timer = setTimeout(() => void ask(0), FROM_VIDEO_PAUSE_MS);
    return () => {
      current = false;
      clearTimeout(timer);
      clearTimeout(say);
      setLooking(false);
    };
  }, [key, channelId]);

  return { found, looking, settled: answered || !key };
}
