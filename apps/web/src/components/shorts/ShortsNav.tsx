'use client';

/**
 * Next and previous Short on /[locale]/shorts/{id} (owner decision D-SEO-10). The next Short comes
 * from the public Shorts feed (GET {api}/api/v1/shorts?after={id}, newest first, the same order as
 * www's Shorts viewer); previous goes back through the Shorts seen in this tab. Buttons, ↑ ↓ /
 * Page Up / Page Down, and a vertical swipe all do the same; each move is a normal navigation, so the
 * URL, history and the page's metadata follow, and the watch shell keeps the player mounted.
 */
import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { usePathname, useRouter } from 'next/navigation';
import { useLanguage } from '@/hooks/useLanguage';
import { getApiUrl } from '@/lib/runtime-config';
import { useViewerBlocks } from '@/components/viewer-blocks/ViewerBlocksProvider';
import { logger } from '@/lib/logger-client';
import { VIDEO_PLAYER_ID } from '@/components/SkipLinks/SkipLinksBase';

const SHORT_PATH = /^\/(en|ar)\/shorts\/([^/?#]+)\/?$/;
const SWIPE_MIN_PX = 80;
const SWIPE_MAX_MS = 700;

const SHORTS_PAGE = 5;
/** Pages read past Shorts of blocked channels before giving up (a viewer who blocked a lot) */
const SKIP_PAGES = 4;

/**
 * The next Short after `id` in the public feed, or null at the end. Shorts of channels the viewer
 * blocked are skipped (wiki AUN-VIEWER-BLOCKS), reading on a few pages when a whole page is theirs.
 */
export async function nextShortId(
  api: string,
  id: string,
  fetcher: typeof fetch = fetch,
  isChannelBlocked: (channelId: string | null | undefined) => boolean = () => false,
): Promise<string | null> {
  let after = id;
  for (let page = 0; page < SKIP_PAGES; page++) {
    const res = await fetcher(`${api.replace(/\/$/, '')}/api/v1/shorts?after=${encodeURIComponent(after)}&limit=${SHORTS_PAGE}`, { credentials: 'omit' });
    if (!res.ok) return null;
    const body = (await res.json()) as { items?: { id?: unknown; channelId?: unknown }[] };
    const items = body.items ?? [];
    const next = items.find((i): i is { id: string; channelId?: unknown } => typeof i.id === 'string' && i.id !== id && !isChannelBlocked(typeof i.channelId === 'string' ? i.channelId : null));
    if (next) return next.id;
    const last = items.at(-1)?.id;
    if (items.length < SHORTS_PAGE || typeof last !== 'string' || last === after) return null;
    after = last;
  }
  return null;
}

const typing = (el: Element | null) => !!el && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || (el as HTMLElement).isContentEditable);

export function ShortsNav() {
  const pathname = usePathname();
  const router = useRouter();
  const { t, locale } = useLanguage();
  const { isChannelBlocked } = useViewerBlocks();
  const match = pathname ? SHORT_PATH.exec(pathname) : null;
  const id = match ? decodeURIComponent(match[2]) : null;
  /** Shorts this tab moved through, so "previous" can go back (state, not a ref: the buttons follow it) */
  const [trail, setTrail] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [atEnd, setAtEnd] = useState(false);
  /** The player box the buttons sit in. They live inside it (its inline-end edge, vertically centred),
      so they scroll with the player and never sit on the comments, the Related column or anything
      else on the page (#1513). Keys and swipes work wherever the page is scrolled. */
  const [host, setHost] = useState<HTMLElement | null>(null);

  useEffect(() => {
    // On the page of all Shorts, which shares this layout: the next Short opened is the first one again
    if (!id) {
      setTrail([]);
      return;
    }
    setTrail((current) => {
      const at = current.indexOf(id);
      return at >= 0 ? current.slice(0, at + 1) : [...current, id];
    });
    setAtEnd(false);
  }, [id]);

  const canGoBack = !!id && trail.indexOf(id) > 0;

  const next = useCallback(async () => {
    if (!id || busy) return;
    setBusy(true);
    try {
      const nextId = await nextShortId(getApiUrl(), id, fetch, isChannelBlocked);
      if (nextId) router.push(`/${locale}/shorts/${encodeURIComponent(nextId)}`);
      else setAtEnd(true);
    } catch (error) {
      logger.warn('[ShortsNav] next Short failed', { id, error });
    } finally {
      setBusy(false);
    }
  }, [busy, id, isChannelBlocked, locale, router]);

  const previous = useCallback(() => {
    if (canGoBack) router.back();
  }, [canGoBack, router]);

  useEffect(() => {
    if (!id) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey || typing(document.activeElement)) return;
      if (e.key === 'ArrowDown' || e.key === 'PageDown') {
        e.preventDefault();
        void next();
      } else if (e.key === 'ArrowUp' || e.key === 'PageUp') {
        e.preventDefault();
        previous();
      }
    };
    let start: { y: number; x: number; at: number } | null = null;
    const onStart = (e: TouchEvent) => {
      const p = e.touches[0];
      start = p ? { y: p.clientY, x: p.clientX, at: Date.now() } : null;
    };
    const onEnd = (e: TouchEvent) => {
      const p = e.changedTouches[0];
      if (!start || !p) return;
      const dy = p.clientY - start.y;
      const dx = p.clientX - start.x;
      const quick = Date.now() - start.at <= SWIPE_MAX_MS;
      start = null;
      if (!quick || Math.abs(dy) < SWIPE_MIN_PX || Math.abs(dx) > Math.abs(dy)) return;
      if (dy < 0) void next();
      else previous();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('touchstart', onStart, { passive: true });
    window.addEventListener('touchend', onEnd, { passive: true });
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('touchstart', onStart);
      window.removeEventListener('touchend', onEnd);
    };
  }, [id, next, previous]);

  useEffect(() => {
    if (!id) return;
    let frame = 0;
    let tries = 0;
    const attach = () => {
      const player = document.getElementById(VIDEO_PLAYER_ID);
      if (player) setHost(player);
      else if (tries++ < 120) frame = requestAnimationFrame(attach);
    };
    attach();
    return () => cancelAnimationFrame(frame);
  }, [id]);

  if (!id || !host) return null;
  const button =
    // Opaque face (the dialog colour, never see-through over the video); disabled uses AA disabled tokens
    'pointer-events-auto inline-flex h-11 w-11 items-center justify-center rounded-full border border-[var(--fanous-color-border,currentColor)] bg-[var(--fanous-c-dialog-bg,var(--fanous-color-surface))] text-lg text-[var(--fanous-color-text-primary)] shadow disabled:cursor-not-allowed disabled:border-[var(--fanous-c-divider-line)] disabled:bg-[var(--fanous-c-button-secondary-disabled-bg)] disabled:text-[var(--fanous-c-button-secondary-disabled-text)] disabled:shadow-none focus-visible:outline focus-visible:outline-2';
  return createPortal(
    <nav
      aria-label={t.video.nextShort && t.video.previousShort ? `${t.video.previousShort} / ${t.video.nextShort}` : 'Shorts'}
      className="shorts-nav pointer-events-none absolute end-3 top-1/2 z-30 flex -translate-y-1/2 flex-col gap-3"
      data-testid="shorts-nav"
    >
      <button type="button" className={button} onClick={previous} disabled={!canGoBack} aria-label={t.video.previousShort ?? 'Previous Short'} data-testid="shorts-prev">
        <span aria-hidden="true">↑</span>
      </button>
      <button type="button" className={button} onClick={() => void next()} disabled={busy || atEnd} aria-label={t.video.nextShort ?? 'Next Short'} data-testid="shorts-next">
        <span aria-hidden="true">↓</span>
      </button>
    </nav>,
    host,
  );
}
