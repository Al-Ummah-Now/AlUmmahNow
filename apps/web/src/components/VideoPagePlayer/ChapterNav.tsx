/**
 * Previous / next chapter controls under the watch-page player (Epic 8.1),
 * with the current chapter's title between them and the chapter list's button at the end. Icons follow reading
 * direction (mirrored in RTL); the keyboard equivalent is Ctrl/Alt + arrow.
 */

'use client';

import type { Ref } from 'react';
import type { VideoChapter } from '@al-ummah/shared-types';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useLanguage } from '@/hooks/useLanguage';
import { getChapterTitle } from '@/lib/video/chapters';

/**
 * The chapter bar's box, shared by ChapterNav and the space held for it: the
 * same margin, padding and card, around a 44px row (the bar's buttons).
 */
export const CHAPTER_NAV_BOX = 'mt-2 rounded-lg bg-gray-50 px-2 py-1 dark:bg-gray-900';

/**
 * Holds the chapter bar's place while a video known to have chapters loads
 * (the watch skeleton, then the player until its chapters arrive), so the
 * title and everything under it do not jump down when the bar appears.
 */
export function ChapterNavPlaceholder() {
  return (
    <div aria-hidden="true" data-testid="chapter-nav-placeholder" className={CHAPTER_NAV_BOX}>
      <div className="h-11" />
    </div>
  );
}

/** The bar's buttons, the chapter list's among them */
export const CHAPTER_NAV_BUTTON =
  'inline-flex min-h-11 min-w-11 items-center justify-center gap-1 rounded-full px-3 text-sm font-medium ' +
  'text-gray-800 hover:bg-gray-100 disabled:cursor-not-allowed aun-disabled-ghost dark:text-gray-100 dark:hover:bg-gray-800 ' +
  'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600';

interface ChapterNavProps {
  chapters: VideoChapter[];
  currentChapterIndex: number;
  currentChapter: VideoChapter | null;
  onPrevious: () => void;
  onNext: () => void;
  /** The place at the bar's end for the chapter list's button */
  listButtonSlot?: Ref<HTMLSpanElement>;
}

export function ChapterNav({ chapters, currentChapterIndex, currentChapter, onPrevious, onNext, listButtonSlot }: ChapterNavProps) {
  const { t, isRTL, lang } = useLanguage();
  const PrevIcon = isRTL ? ChevronRight : ChevronLeft;
  const NextIcon = isRTL ? ChevronLeft : ChevronRight;
  // Before the first chapter there is no current one; "next" still goes to the first
  const hasNext = currentChapterIndex < chapters.length - 1;
  const hasPrevious = currentChapterIndex >= 0;
  return (
    <nav
      aria-label={t.video.chapters}
      dir={isRTL ? 'rtl' : 'ltr'}
      data-testid="chapter-nav"
      className={`${CHAPTER_NAV_BOX} flex items-center justify-between gap-2`}
    >
      <button
        type="button"
        onClick={onPrevious}
        disabled={!hasPrevious}
        aria-keyshortcuts="Control+ArrowLeft Alt+ArrowLeft"
        data-testid="chapter-previous"
        className={CHAPTER_NAV_BUTTON}
      >
        <PrevIcon className="h-5 w-5" aria-hidden="true" />
        <span className="hidden sm:inline">{t.video.previousChapter}</span>
        <span className="sr-only sm:hidden">{t.video.previousChapter}</span>
      </button>
      <p className="min-w-0 flex-1 text-center text-sm text-gray-700 dark:text-gray-300" aria-live="polite" data-testid="chapter-nav-current">
        {currentChapter ? (
          <>
            <span className="sr-only">{t.video.currentChapter}: </span>
            <span dir="auto" className="own-dir block truncate">{getChapterTitle(currentChapter, lang)}</span>
          </>
        ) : null}
      </p>
      <button
        type="button"
        onClick={onNext}
        disabled={!hasNext}
        aria-keyshortcuts="Control+ArrowRight Alt+ArrowRight"
        data-testid="chapter-next"
        className={CHAPTER_NAV_BUTTON}
      >
        <span className="hidden sm:inline">{t.video.nextChapter}</span>
        <span className="sr-only sm:hidden">{t.video.nextChapter}</span>
        <NextIcon className="h-5 w-5" aria-hidden="true" />
      </button>
      <span ref={listButtonSlot} className="contents" />
    </nav>
  );
}

export default ChapterNav;
