'use client';

/**
 * Choose videos › Suggested (wiki AUN-PLAYLIST-SUGGEST › Screens): the next numbers of the series,
 * numbers missing inside it, then related videos of the channel. Seeded by the playlist being edited
 * and the videos ticked so far; one tap adds a video to the picker's selection.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Film, Sparkles } from 'lucide-react';
import {
  formatInteger, PLAYLIST_SUGGEST_SEED_MAX, PLAYLIST_SUGGEST_VIDEOS_DEFAULT,
  type SuggestedVideo, type SuggestedVideos,
} from '@al-ummah/shared-types';
import { useLanguage } from '@/hooks/useLanguage';
import { reportError } from '@/lib/errors/reporter';
import { joinMeta } from '@/lib/i18n/meta-separator';
import { fill, formatDuration } from '../text';
import { MUTED, TEXT } from '../styles';
import type { PickedVideo } from '../VideoPicker';
import { suggestRequest } from './client';
import { suggestStrings, type SuggestLocale } from './strings';
import { suggestTitle } from './SuggestedPlaylists';

const SEED_DELAY_MS = 400;

/** What the picker keeps of a suggested video (its tray shows the title in each language). */
export function pickedFromSuggestion(item: SuggestedVideo): PickedVideo {
  const v = item.video;
  const titleLocalized = { ...(v.titleEn ? { en: v.titleEn } : {}), ...(v.titleAr ? { ar: v.titleAr } : {}) };
  return {
    id: v.id,
    title: v.title,
    ...(Object.keys(titleLocalized).length ? { titleLocalized } : {}),
    ...(v.thumbnailUrl ? { thumbnailUrl: v.thumbnailUrl } : {}),
    ...(v.isShort ? { isShort: true } : {}),
  };
}

/**
 * The row after an answer: what it shows stays in place while it is still suggested or ticked, then the new
 * ones, each video once. So a tick never reshuffles the row.
 */
export function mergeSuggested(shown: readonly SuggestedVideo[], answer: readonly SuggestedVideo[], ticked: ReadonlySet<string>): SuggestedVideo[] {
  const fresh = new Map(answer.map((i) => [i.video.id, i]));
  const merged = new Map(shown.filter((i) => fresh.has(i.video.id) || ticked.has(i.video.id)).map((i) => [i.video.id, fresh.get(i.video.id) ?? i]));
  for (const [id, item] of fresh) if (!merged.has(id)) merged.set(id, item);
  return [...merged.values()].slice(0, PLAYLIST_SUGGEST_VIDEOS_DEFAULT);
}

const NONE: SuggestedVideo[] = [];

/** The suggested videos for the playlist being edited and the videos ticked so far. `hold` keeps them as they are. */
export function useSuggestedVideos({ enabled, channelId, playlistId, selected, hold = false }: {
  enabled: boolean;
  channelId: string;
  /** The playlist being edited (its videos seed the row and are left out). */
  playlistId?: string;
  selected: PickedVideo[];
  hold?: boolean;
}): SuggestedVideo[] {
  const { lang } = useLanguage();
  const locale: SuggestLocale = lang === 'ar' ? 'ar' : 'en';
  // The seed is what is ticked, newest last
  const seedKey = useMemo(() => selected.slice(-PLAYLIST_SUGGEST_SEED_MAX).map((v) => v.id).join(','), [selected]);
  const [seed, setSeed] = useState(seedKey);
  const [items, setItems] = useState(NONE);
  const ticked = useRef<Set<string>>(new Set());
  ticked.current = useMemo(() => new Set(selected.map((v) => v.id)), [selected]);

  useEffect(() => {
    if (hold) return;
    const timer = window.setTimeout(() => setSeed(seedKey), SEED_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [seedKey, hold]);

  useEffect(() => {
    if (!enabled || (!playlistId && !seed)) { setItems(NONE); return; }
    const controller = new AbortController();
    const query = new URLSearchParams({ channelId, limit: String(PLAYLIST_SUGGEST_VIDEOS_DEFAULT) });
    if (playlistId) query.set('playlistId', playlistId);
    if (seed) query.set('seed', seed);
    suggestRequest<SuggestedVideos>(locale, '/videos?' + query, undefined, controller.signal)
      .then((answer) => {
        // An answer that was already on its way when the seed changed is an old one
        if (!controller.signal.aborted) setItems((shown) => mergeSuggested(shown, answer.items, ticked.current));
      })
      // The row is a shortcut: when it fails the picker below still works, so it stays out
      .catch((error) => {
        if (controller.signal.aborted) return;
        reportError(error, { extra: { step: 'playlist-suggested-videos', channelId } });
        setItems(NONE);
      });
    return () => controller.abort();
  }, [enabled, channelId, playlistId, seed, locale]);

  return items;
}

interface Props {
  items: readonly SuggestedVideo[];
  selected: PickedVideo[];
  onChange: (next: PickedVideo[]) => void;
  idPrefix: string;
}

export function SuggestedVideosRow({ items, selected, onChange, idPrefix }: Props) {
  const { lang } = useLanguage();
  const locale: SuggestLocale = lang === 'ar' ? 'ar' : 'en';
  const t = suggestStrings[locale];
  const selectedIds = useMemo(() => new Set(selected.map((v) => v.id)), [selected]);
  if (items.length === 0) return null;

  const toggle = (item: SuggestedVideo) => {
    onChange(selectedIds.has(item.video.id) ? selected.filter((v) => v.id !== item.video.id) : [...selected, pickedFromSuggestion(item)]);
  };
  const reason = (item: SuggestedVideo) => {
    const label = item.reason === 'next_in_series' ? t.reasonNext : item.reason === 'missing_in_series' ? t.reasonMissing : t.reasonRelated;
    return joinMeta(locale, [label, item.number !== null ? fill(t.number, { n: formatInteger(locale, item.number) }) : null], '·');
  };

  return (
    <section className="pl-tray space-y-2 rounded-[var(--r-md)] p-3" aria-labelledby={`${idPrefix}-suggested`} data-testid="picker-suggested">
      <div>
        <h4 id={`${idPrefix}-suggested`} className={`inline-flex items-center gap-2 text-sm font-semibold ${TEXT}`}>
          <Sparkles className="h-4 w-4 flex-none" aria-hidden="true" />
          {t.pickerSuggested}
        </h4>
        <p className={`text-xs ${MUTED}`}>{t.pickerHelp}</p>
      </div>
      <ul className="grid gap-1 @2xl:grid-cols-2">
        {items.map((item) => {
          const v = item.video;
          const title = suggestTitle(v, locale);
          const on = selectedIds.has(v.id);
          const duration = formatDuration(v.durationSeconds, locale);
          return (
            <li key={v.id}>
              {/* The picker's own row: a tap anywhere ticks it into the selection the grid below shares */}
              <label className="pl-row relative flex cursor-pointer items-center gap-3 p-2" data-selected={on || undefined} data-testid="picker-suggested-video" data-video-id={v.id} data-reason={item.reason}>
                <input
                  type="checkbox"
                  className="peer pl-hit"
                  checked={on}
                  onChange={() => toggle(item)}
                  aria-label={fill(on ? t.removeVideo : t.addVideo, { title })}
                  data-testid="picker-suggested-add"
                />
                <span className="ck pl-ck flex-none" data-on={on || undefined} aria-hidden="true">{on && <Check />}</span>
                <span className={`pl-thumb relative flex-none ${v.isShort ? 'pl-thumb-short' : '@max-md:!w-[72px]'}`}>
                  {v.thumbnailUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={v.thumbnailUrl} alt="" loading="lazy" />
                  ) : <Film className="h-5 w-5" aria-hidden="true" />}
                  {duration && <span className="pl-dur">{duration}</span>}
                </span>
                <span className="min-w-0 flex-1">
                  <span dir="auto" className={`own-dir line-clamp-2 text-sm font-medium ${TEXT}`}>{title}</span>
                  <span className={`block text-xs ${MUTED}`}>{reason(item)}</span>
                </span>
              </label>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
