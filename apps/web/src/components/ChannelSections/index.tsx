'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { listChannelSectionsPopulated } from '@/lib/api/channel-sections';
import { useChannelViewer } from '@/components/Channel/ChannelViewerContext';
import { useLanguage } from '@/hooks/useLanguage';
import { logger } from '@/lib/logger-client';
import { ChannelSectionRenderer } from './ChannelSectionRenderer';
import { fallbackSections, sectionHasContent, type ChannelHomeFallback, type PopulatedChannelSection } from './sectionData';
import { loadChannelHomeFallback, loadFallbackPlaylists } from './fallback';
import type { ChannelHomeLayout } from '@/lib/channel-design/home-layout';
import { withoutLiveNow, type ChannelLiveStream } from '@/lib/live/channel-live';

interface ChannelSectionsProps {
  channelId: string;
  /**
   * The populated sections the server already read (server-rendered Home tab, wiki AUN-SEO phase 4):
   * shown from the first paint and not fetched again. Missing when the server had none in time.
   */
  initialSections?: PopulatedChannelSection[];
  /** The server dropped an image only the viewer may see: reload the sections after hydration */
  initialPartial?: boolean;
  /** The server's fallback (latest uploads) for a channel without sections to show (#1206) */
  initialFallback?: ChannelHomeFallback;
  /**
   * The published layout (channel design, wiki AUN-CHANNEL-DESIGN §7): page-builder blocks (drawn on
   * the server) and sections, in the owner's order. A section the layout doesn't name (one added since)
   * follows, in its stored order. null: the sections as they are.
   */
  layout?: ChannelHomeLayout | null;
  /** The channel's streams on air, which the page shows above the sections: not shown in them again */
  liveNow?: ChannelLiveStream[];
}

type LoadState =
  | { status: 'loading' }
  | { status: 'ready'; sections: PopulatedChannelSection[] }
  | { status: 'failed' };

/**
 * The channel Home tab: the channel's sections in the owner's order, every
 * one populated by a single API call. If that call fails, visitors see
 * nothing; people who can edit the channel get a retry.
 */
export function ChannelSections({ channelId, initialSections, initialPartial = false, initialFallback, layout = null, liveNow }: ChannelSectionsProps) {
  const { t } = useLanguage();
  const { canEditLayout } = useChannelViewer();
  const [state, setState] = useState<LoadState>(() => (initialSections ? { status: 'ready', sections: initialSections } : { status: 'loading' }));
  const [attempt, setAttempt] = useState(0);
  // The channel the server's sections belong to: its first load is skipped (a retry fetches)
  const seededChannel = useRef<string | null>(initialSections ? channelId : null);

  useEffect(() => {
    const quiet = seededChannel.current === channelId && attempt === 0;
    // The server's sections are shown: reload them only when it had to drop an image, without a skeleton
    if (quiet && !initialPartial) return undefined;
    if (!quiet) seededChannel.current = null;
    let cancelled = false;
    if (!quiet) setState({ status: 'loading' });
    listChannelSectionsPopulated(channelId)
      .then((sections) => {
        if (cancelled) return;
        if (!sections) {
          logger.error('ChannelSections: sections response was not usable', { channelId });
          if (!quiet) setState({ status: 'failed' });
          return;
        }
        setState({ status: 'ready', sections: sections as PopulatedChannelSection[] });
      })
      .catch((error) => {
        logger.error('ChannelSections: loading sections failed', { channelId, error });
        if (!cancelled && !quiet) setState({ status: 'failed' });
      });
    return () => {
      cancelled = true;
    };
  }, [channelId, attempt, initialPartial]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  const sections = useMemo(() => (state.status === 'ready' ? withoutLiveNow(state.sections, liveNow) : []), [state, liveNow]);

  // No section has anything to show (none made yet, or all empty): the latest uploads instead, YouTube style (#1206)
  const hasBlocks = !!layout?.entries.some((e) => e.kind === 'blocks');
  const needsFallback = state.status === 'ready' && !hasBlocks && !sections.some(sectionHasContent);
  const [fallback, setFallback] = useState<{ channelId: string; data: ChannelHomeFallback } | null>(
    initialFallback ? { channelId, data: initialFallback } : null,
  );
  const shownFallback = fallback?.channelId === channelId ? fallback.data : null;
  useEffect(() => {
    if (!needsFallback || shownFallback) return undefined;
    let cancelled = false;
    loadChannelHomeFallback(channelId)
      .then((data) => {
        if (!cancelled) setFallback({ channelId, data });
      })
      .catch((error) => logger.warn('ChannelSections: loading the uploads fallback failed', { channelId, error }));
    return () => {
      cancelled = true;
    };
  }, [needsFallback, shownFallback, channelId]);
  // The server's fallback came without the playlists (they were late): add them once loaded
  const playlistsMissing = !!shownFallback && shownFallback.playlists === undefined;
  useEffect(() => {
    if (!playlistsMissing) return undefined;
    let cancelled = false;
    loadFallbackPlaylists(channelId)
      .catch(() => [])
      .then((playlists) => {
        if (!cancelled) setFallback((prev) => (prev && prev.channelId === channelId ? { channelId, data: { ...prev.data, playlists } } : prev));
      });
    return () => {
      cancelled = true;
    };
  }, [playlistsMissing, channelId]);

  if (state.status === 'loading') return <ChannelSectionsSkeleton />;

  if (state.status === 'failed') {
    if (!canEditLayout) return null;
    return (
      <div role="alert" data-testid="channel-sections-load-failed" className="flex flex-col items-start gap-3 rounded-lg border border-border bg-muted p-4 sm:flex-row sm:items-center">
        <p className="flex-1 text-sm text-foreground">{t.channelSections.loadFailedForOwner}</p>
        <button
          type="button"
          onClick={retry}
          className="rounded-md bg-brand px-4 py-2 text-sm font-semibold text-on-brand hover:bg-brand-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {t.channelSections.retry}
        </button>
      </div>
    );
  }

  if (needsFallback) {
    if (!shownFallback) return <ChannelSectionsSkeleton />;
    const uploads = fallbackSections(channelId, shownFallback);
    if (uploads.length === 0) return null;
    return (
      <div className="space-y-8" data-testid="channel-sections" data-fallback="uploads">
        {uploads.map((section, index) => (
          <ChannelSectionRenderer key={section.id} section={section} channelId={channelId} leading={index === 0} />
        ))}
      </div>
    );
  }

  if (layout) return <LayoutSections channelId={channelId} layout={layout} sections={sections} />;

  return (
    <div className="space-y-8" data-testid="channel-sections">
      {sections.map((section, index) => (
        <ChannelSectionRenderer key={section.id} section={section} channelId={channelId} leading={index === 0} />
      ))}
    </div>
  );
}

/** The published layout's entries in order, then any section it doesn't name. */
function LayoutSections({ channelId, layout, sections }: { channelId: string; layout: ChannelHomeLayout; sections: PopulatedChannelSection[] }) {
  const byId = new Map(sections.map((s) => [s.id, s]));
  const named = new Set(layout.entries.flatMap((e) => (e.kind === 'section' ? [e.sectionId] : [])));
  type Shown = { kind: 'blocks'; key: string; html: string } | { kind: 'section'; section: PopulatedChannelSection };
  const shown: Shown[] = [
    ...layout.entries.flatMap((e): Shown[] => {
      if (e.kind === 'blocks') return [e];
      const section = byId.get(e.sectionId);
      return section ? [{ kind: 'section' as const, section }] : [];
    }),
    ...sections.filter((s) => !named.has(s.id)).map((section) => ({ kind: 'section' as const, section })),
  ];
  return (
    <div className="space-y-8" data-testid="channel-sections" data-layout="">
      {shown.map((entry, index) =>
        entry.kind === 'blocks' ? (
          // Trusted HTML: renderPageBlocks escapes every text and writes only checked links
          <div key={`b-${entry.key}`} data-testid="channel-layout-blocks" dangerouslySetInnerHTML={{ __html: entry.html }} />
        ) : (
          <ChannelSectionRenderer key={entry.section.id} section={entry.section} channelId={channelId} leading={index === 0} />
        ),
      )}
    </div>
  );
}

function ChannelSectionsSkeleton() {
  return (
    <div className="space-y-8" aria-hidden="true" data-testid="channel-sections-loading">
      {[1, 2, 3].map((i) => (
        <div key={i} className="animate-pulse space-y-4">
          <div className="h-6 w-48 rounded bg-muted" />
          <div className="flex gap-4 overflow-hidden pb-2">
            {[1, 2, 3, 4, 5].map((j) => (
              <div key={j} className="w-64 flex-shrink-0 space-y-2">
                <div className="aspect-video rounded bg-muted" />
                <div className="h-4 w-3/4 rounded bg-muted" />
                <div className="h-3 w-1/2 rounded bg-muted" />
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
