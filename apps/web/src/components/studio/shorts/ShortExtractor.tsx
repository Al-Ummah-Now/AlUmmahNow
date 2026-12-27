'use client';

/**
 * Studio "Make a Short" (wiki AUN-SHORTS-EXTRACT §6): pick a part of one of the channel's videos,
 * frame it, name it, and the media job cuts it into a new Short (a normal draft video). The list
 * below shows every Short made from this video with live status.
 *
 * Opens from the edit page, or from an AUN-SHORTS-SUGGEST card through the deep link
 * `?start=&end=&title=&suggestionId=&framing=&cropX=`.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import Link from '@/components/common/AppLink';
import {
  formatClock,
  formatInteger,
  isShortExtractionFinished,
  SHORT_EXTRACT_DESCRIPTION_MAX,
  VIDEO_TITLE_TOO_LONG,
  SHORT_EXTRACT_VISIBILITIES,
  type ShortExtractVisibility,
  type ShortExtractionView,
  type ShortFraming,
} from '@al-ummah/shared-types';
import { Button } from '@/components/ui/button';
import { StudioBackLink } from '@/components/studio/StudioBackLink';
import { useLanguage } from '@/hooks/useLanguage';
import { reportError } from '@/lib/errors/reporter';
import { logger } from '@/lib/logger-client';
import {
  createShortExtraction,
  deleteShortExtraction,
  getShortExtraction,
  listShortExtractions,
  markSuggestionExtracted,
  retryShortExtraction,
  ShortsRequestError,
} from '@/lib/studio/shorts-client';
import { defaultFraming, parseShortQuery, type ShortRange } from '@/lib/studio/shorts';
import { ReframePreview } from './ReframePreview';
import { ShortRangePicker } from './ShortRangePicker';
import { apiErrorMessage } from '@/lib/brand';

/** How often a running extraction is read (each read also moves a rendered Short along). */
export const SHORT_POLL_MS = 3000;

export interface ShortSourceVideo {
  id: string;
  title: string;
  /** A playable file for the preview (the editor's own) */
  videoUrl?: string;
  poster?: string;
  width?: number;
  height?: number;
  duration?: number;
}

interface Props {
  locale: string;
  channelId: string;
  video: ShortSourceVideo;
}

type ErrorKey = keyof ReturnType<typeof useLanguage>['t']['studio']['shorts']['errors'];

/** queued, rendering and processing: still moving, so the page keeps reading it */
const isActive = (item: ShortExtractionView) => !isShortExtractionFinished(item.status);

export function ShortExtractor({ locale, channelId, video }: Props) {
  const { t, lang } = useLanguage();
  const text = t.studio.shorts;
  const search = useSearchParams();
  const duration = video.duration ?? 0;
  const query = useMemo(
    () => parseShortQuery(search ?? new URLSearchParams(), duration, { width: video.width, height: video.height }),
    [search, duration, video.width, video.height],
  );

  const [range, setRange] = useState<ShortRange>(query.range);
  const [framing, setFraming] = useState<ShortFraming>(query.framing ?? defaultFraming(video.width, video.height));
  const [title, setTitle] = useState(query.title ?? video.title);
  const [description, setDescription] = useState('');
  const [visibility, setVisibility] = useState<ShortExtractVisibility>('draft');
  const [includeSourceLink, setIncludeSourceLink] = useState(true);
  const [copyCaptions, setCopyCaptions] = useState(true);
  const [items, setItems] = useState<ShortExtractionView[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [playhead, setPlayhead] = useState(query.range.startSec);
  const [previewing, setPreviewing] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const marked = useRef(new Set<string>());
  const editBase = `/${locale}/studio/${encodeURIComponent(channelId)}/content/videos`;

  const errorText = useCallback((err: unknown) => {
    const code = err instanceof ShortsRequestError ? err.code : '';
    if (code === VIDEO_TITLE_TOO_LONG) return apiErrorMessage(code, 400, lang);
    if (Object.hasOwn(text.errors, code)) return text.errors[code as ErrorKey];
    reportError(err, { shown: true, status: err instanceof ShortsRequestError ? err.status : undefined, extra: { area: 'studio-shorts', videoId: video.id } });
    return text.errors.generic;
  }, [text.errors, video.id, lang]);

  const upsert = useCallback((next: ShortExtractionView) => {
    setItems((current) => {
      const found = current.some((item) => item.id === next.id);
      return found ? current.map((item) => (item.id === next.id ? next : item)) : [next, ...current];
    });
  }, []);

  // The Shorts already made from this video
  useEffect(() => {
    const controller = new AbortController();
    listShortExtractions(channelId, video.id, controller.signal)
      .then(setItems)
      .catch((err) => {
        if (controller.signal.aborted) return;
        logger.warn('[Studio shorts] List failed', { videoId: video.id, code: err instanceof ShortsRequestError ? err.code : 'network' });
      });
    return () => controller.abort();
  }, [channelId, video.id]);

  // Running extractions are read every few seconds until they finish
  const activeIds = items.filter(isActive).map((item) => item.id).join(',');
  useEffect(() => {
    if (!activeIds) return;
    const controller = new AbortController();
    const timer = setInterval(() => {
      for (const id of activeIds.split(',')) {
        getShortExtraction(channelId, video.id, id, controller.signal).then(upsert).catch((err) => {
          if (!controller.signal.aborted) logger.debug('[Studio shorts] Status read failed', { id, code: err instanceof ShortsRequestError ? err.code : 'network' });
        });
      }
    }, SHORT_POLL_MS);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, [activeIds, channelId, video.id, upsert]);

  // A suggested Short tells AUN-SHORTS-SUGGEST it was made, once, when the Short exists
  useEffect(() => {
    if (!query.suggestionId) return;
    for (const item of items) {
      if (item.suggestionId !== query.suggestionId || !item.targetVideoId || marked.current.has(item.id)) continue;
      marked.current.add(item.id);
      void markSuggestionExtracted(channelId, query.suggestionId, item.targetVideoId);
    }
  }, [items, query.suggestionId, channelId]);

  // The playhead, and the clip preview looping between start and end
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const onTime = () => {
      setPlayhead(v.currentTime);
      if (previewing && (v.currentTime >= range.endSec || v.currentTime < range.startSec - 0.25)) v.currentTime = range.startSec;
    };
    v.addEventListener('timeupdate', onTime);
    v.addEventListener('seeked', onTime);
    return () => {
      v.removeEventListener('timeupdate', onTime);
      v.removeEventListener('seeked', onTime);
    };
  }, [previewing, range.startSec, range.endSec]);

  // Open at the suggested start
  useEffect(() => {
    const v = videoRef.current;
    if (!v || query.range.startSec <= 0) return;
    const seek = () => {
      v.currentTime = query.range.startSec;
    };
    if (v.readyState >= 1) seek();
    else v.addEventListener('loadedmetadata', seek, { once: true });
  }, [query.range.startSec]);

  const seek = (sec: number) => {
    setPlayhead(sec);
    if (videoRef.current) videoRef.current.currentTime = sec;
  };
  const togglePreview = () => {
    const v = videoRef.current;
    if (previewing) {
      setPreviewing(false);
      v?.pause();
      return;
    }
    setPreviewing(true);
    if (v) {
      v.currentTime = range.startSec;
      void v.play?.()?.catch?.(() => undefined);
    }
  };

  const submit = async () => {
    setError(null);
    setNotice(null);
    setSubmitting(true);
    try {
      const created = await createShortExtraction(channelId, video.id, {
        startSec: range.startSec,
        endSec: range.endSec,
        framing,
        title: title.trim(),
        description: description.trim() || undefined,
        visibility,
        includeSourceLink,
        copyCaptions,
        suggestionId: query.suggestionId,
      });
      upsert(created);
      setNotice(text.created);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSubmitting(false);
    }
  };

  const act = async (item: ShortExtractionView, action: 'retry' | 'delete') => {
    setError(null);
    try {
      if (action === 'retry') upsert(await retryShortExtraction(channelId, video.id, item.id));
      else {
        const next = await deleteShortExtraction(channelId, video.id, item.id);
        // A dismissed failure leaves the list; a cancelled run shows as cancelled
        if (item.status === 'failed') setItems((current) => current.filter((row) => row.id !== item.id));
        else upsert(next);
      }
    } catch (err) {
      setError(errorText(err));
    }
  };

  const statusText = (item: ShortExtractionView) => item.status === 'rendering'
    ? text.list.rendering.replace('{progress}', formatInteger(lang, item.progress))
    : text.list[item.status];
  const visibilityLabel = (value: ShortExtractVisibility) => text.details[value];
  const canSubmit = !submitting && title.trim().length > 0;

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-6" data-testid="short-extractor">
      <div>
        <StudioBackLink href={`${editBase}/${encodeURIComponent(video.id)}/edit`} label={text.back} />
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-xl font-semibold text-foreground">{text.heading}</h1>
          {query.suggested && query.suggestionId && (
            <span data-testid="short-suggested-badge" className="rounded-full bg-primary/10 px-3 py-1 text-xs font-medium text-primary">{text.suggested}</span>
          )}
        </div>
        <p className="own-dir mt-1 break-words text-sm text-muted-foreground" dir="auto">{video.title}</p>
      </div>

      <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <ShortRangePicker
          durationSec={duration}
          range={range}
          onChange={setRange}
          playheadSec={playhead}
          onSeek={seek}
          previewing={previewing}
          onTogglePreview={togglePreview}
        />
        <ReframePreview
          src={video.videoUrl}
          poster={video.poster}
          width={video.width}
          height={video.height}
          framing={framing}
          onFramingChange={setFraming}
          videoRef={videoRef}
        />
      </div>

      <section aria-labelledby="short-details-heading" className="flex flex-col gap-4">
        <h2 id="short-details-heading" className="text-base font-semibold text-foreground">{text.details.heading}</h2>
        <label className="flex flex-col gap-1 text-sm font-medium text-foreground">
          {text.details.title}
          <input
            data-testid="short-title"
            value={title}
            dir={title ? 'auto' : undefined}
            required
            onChange={(event) => setTitle(event.target.value)}
            className="h-11 rounded-md border border-input bg-background px-3 text-sm font-normal"
          />
        </label>
        <label className="flex flex-col gap-1 text-sm font-medium text-foreground">
          {text.details.description}
          <textarea
            data-testid="short-description"
            value={description}
            dir={description ? 'auto' : undefined}
            maxLength={SHORT_EXTRACT_DESCRIPTION_MAX}
            rows={3}
            onChange={(event) => setDescription(event.target.value)}
            className="rounded-md border border-input bg-background px-3 py-2 text-sm font-normal"
          />
        </label>
        <fieldset className="flex flex-col gap-2">
          <legend className="text-sm font-medium text-foreground">{text.details.visibility}</legend>
          <div className="flex flex-wrap gap-4">
            {SHORT_EXTRACT_VISIBILITIES.map((value) => (
              <label key={value} className="flex min-h-11 items-center gap-2 text-sm text-foreground">
                <input type="radio" name="short-visibility" value={value} checked={visibility === value} onChange={() => setVisibility(value)} data-testid={`short-visibility-${value}`} />
                {visibilityLabel(value)}
              </label>
            ))}
          </div>
          {visibility !== 'draft' && <p className="text-sm text-muted-foreground">{text.details.visibilityNote}</p>}
        </fieldset>
        <label className="flex min-h-11 items-start gap-2 text-sm text-foreground">
          <input type="checkbox" className="mt-1 h-4 w-4" checked={includeSourceLink} onChange={(event) => setIncludeSourceLink(event.target.checked)} data-testid="short-include-source-link" />
          <span>
            {text.details.includeSourceLink}
            <span className="block text-muted-foreground">{text.details.includeSourceLinkHint}</span>
          </span>
        </label>
        <label className="flex min-h-11 items-center gap-2 text-sm text-foreground">
          <input type="checkbox" className="h-4 w-4" checked={copyCaptions} onChange={(event) => setCopyCaptions(event.target.checked)} data-testid="short-copy-captions" />
          {text.details.copyCaptions}
        </label>
      </section>

      <div className="flex flex-col gap-3">
        <div role="status" aria-live="polite" className="text-sm text-foreground" data-testid="short-notice">{notice}</div>
        {error && (
          <p role="alert" data-testid="short-error" className="rounded-md border border-s-4 border-destructive bg-destructive/10 px-4 py-2 text-sm text-foreground">
            {error}
          </p>
        )}
        <div>
          <Button type="button" className="min-h-11" disabled={!canSubmit} onClick={() => void submit()} data-testid="short-create">
            {submitting ? text.creating : text.create}
          </Button>
        </div>
      </div>

      <section aria-labelledby="short-list-heading" className="flex flex-col gap-3" data-testid="short-list">
        <h2 id="short-list-heading" className="text-base font-semibold text-foreground">{text.list.heading}</h2>
        {items.length === 0 ? (
          <p className="text-sm text-muted-foreground">{text.list.empty}</p>
        ) : (
          <ul className="flex flex-col divide-y divide-border rounded-md border border-border">
            {items.map((item) => (
              <li key={item.id} data-testid="short-list-item" data-status={item.status} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
                <div className="min-w-0 flex-1">
                  <p dir="auto" className="own-dir truncate text-sm font-medium text-foreground">{item.title}</p>
                  <p className="text-xs text-muted-foreground">
                    <span dir="ltr">{text.list.range.replace('{start}', formatClock(lang, item.startSec)).replace('{end}', formatClock(lang, item.endSec))}</span>
                    {' · '}
                    <span data-testid="short-list-status">{statusText(item)}</span>
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  {item.targetVideoId && (
                    <Link
                      href={`${editBase}/${encodeURIComponent(item.targetVideoId)}/edit`}
                      data-testid="short-open"
                      className="inline-flex min-h-11 items-center text-sm font-medium text-primary hover:underline"
                    >
                      {text.list.open}
                    </Link>
                  )}
                  {item.status === 'failed' && (
                    <Button type="button" variant="outline" size="sm" className="min-h-11" onClick={() => void act(item, 'retry')} data-testid="short-retry">{text.list.retry}</Button>
                  )}
                  {(item.status === 'queued' || item.status === 'rendering' || item.status === 'failed') && (
                    <Button type="button" variant="ghost" size="sm" className="min-h-11" onClick={() => void act(item, 'delete')} data-testid="short-delete">
                      {item.status === 'failed' ? text.list.dismiss : text.list.cancel}
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
