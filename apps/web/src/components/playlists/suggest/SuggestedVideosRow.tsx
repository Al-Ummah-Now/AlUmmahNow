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

interface Props {
  channelId: string;
  /** The playlist being edited (its videos seed the row and are left out). */
  playlistId?: string;
  selected: PickedVideo[];
  onChange: (next: PickedVideo[]) => void;
  idPrefix: string;
}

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

export function SuggestedVideosRow({ channelId, playlistId, selected, onChange, idPrefix }: Props) {
  const { lang } = useLanguage();
  const locale: SuggestLocale = lang === 'ar' ? 'ar' : 'en';
  const t = suggestStrings[locale];
  // The seed is what was ticked before this row's own adds, newest last; a tap here must not reshuffle the row
  const seedKey = useMemo(() => selected.slice(-PLAYLIST_SUGGEST_SEED_MAX).map((v) => v.id).join(','), [selected]);
  const [seed, setSeed] = useState(seedKey);
  const [items, setItems] = useState<SuggestedVideo[] | null>(null);
  // Videos tapped in this row: they keep their place when the seed changes because of that tap
  const shown = useRef<Set<string>>(new Set());

  useEffect(() => {
    const timer = window.setTimeout(() => setSeed(seedKey), SEED_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [seedKey]);

  useEffect(() => {
    if (!playlistId && !seed) { setItems([]); return; }
    const controller = new AbortController();
    const query = new URLSearchParams({ channelId, limit: String(PLAYLIST_SUGGEST_VIDEOS_DEFAULT) });
    if (playlistId) query.set('playlistId', playlistId);
    if (seed) query.set('seed', seed);
    suggestRequest<SuggestedVideos>(locale, '/videos?' + query, undefined, controller.signal)
      .then((answer) => {
        // Videos this row already shows stay in place when the seed grows from its own Add
        setItems((prev) => {
          const keep = (prev ?? []).filter((i) => shown.current.has(i.video.id));
          const ids = new Set(keep.map((i) => i.video.id));
          return [...keep, ...answer.items.filter((i) => !ids.has(i.video.id))].slice(0, PLAYLIST_SUGGEST_VIDEOS_DEFAULT);
        });
      })
      // The row is a shortcut: when it fails the picker below still works, so it stays out
      .catch((error) => {
        if (controller.signal.aborted) return;
        reportError(error, { extra: { step: 'playlist-suggested-videos', channelId } });
        setItems([]);
      });
    return () => controller.abort();
  }, [channelId, playlistId, seed, locale]);

  const selectedIds = useMemo(() => new Set(selected.map((v) => v.id)), [selected]);
  if (!items || items.length === 0) return null;

  const toggle = (item: SuggestedVideo) => {
    shown.current.add(item.video.id);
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
