'use client';

/**
 * The frame of a home page row: badge, heading, "See all" and one line of cards that scrolls sideways
 * (snap); on a pointer device round buttons page it, and the edge it can still scroll to fades out.
 * The ranked rails (HomeRails) and Live now (live/LiveNowRow) fill it. Styles: theme/home-rails.css.
 */
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, type LucideIcon } from 'lucide-react';
import Link from '@/components/common/AppLink';
import { useLanguage } from '@/hooks/useLanguage';
import { keepPlace, keptPlace } from '@/lib/shorts/place';
import '@/theme/home-rails.css';

/** How far a button pages: most of the visible width, so one card stays in view for context */
const PAGE_FRACTION = 0.85;

interface Edges {
  start: boolean;
  end: boolean;
}

/** Pure: is the list at its start or end? Right to left lists scroll to negative offsets. */
export function scrollEdges(scrollLeft: number, clientWidth: number, scrollWidth: number): Edges {
  const travelled = Math.abs(scrollLeft);
  return { start: travelled <= 2, end: travelled + clientWidth >= scrollWidth - 2 };
}

interface RailFrameProps {
  icon: LucideIcon;
  heading: string;
  /** The heading is a link to the full list */
  headingHref?: string;
  headingId: string;
  testId: string;
  className?: string;
  subtitle?: React.ReactNode;
  /** "See all": where it goes, what it says and its accessible name */
  all?: { href: string; label: string; name: string } | null;
  previousLabel: string;
  nextLabel: string;
  /** data-* attributes of the section */
  data?: Record<`data-${string}`, string | undefined>;
  /** Back from a card returns to this place in the row (lib/shorts/place.ts) */
  placeName?: string;
  /** One <li> per card; none draws the heading only */
  children: React.ReactNode;
  /** Under the row, in the same section: what to say when there is none */
  below?: React.ReactNode;
}

export function RailFrame({ icon: Icon, heading, headingHref, headingId, testId, className, subtitle, all, previousLabel, nextLabel, data, placeName, children, below }: RailFrameProps) {
  const { isRTL } = useLanguage();
  const listRef = useRef<HTMLUListElement>(null);
  const [edges, setEdges] = useState<Edges>({ start: true, end: false });
  const count = React.Children.toArray(children).length;

  const measure = useCallback(() => {
    const list = listRef.current;
    if (list) setEdges(scrollEdges(list.scrollLeft, list.clientWidth, list.scrollWidth));
  }, []);

  useEffect(() => {
    measure();
    const list = listRef.current;
    if (!list || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    return () => observer.disconnect();
  }, [measure, count]);

  useLayoutEffect(() => {
    const place = placeName ? keptPlace<{ left: number; top: number }>(placeName) : undefined;
    if (!place) return;
    if (listRef.current) listRef.current.scrollLeft = place.left;
    window.scrollTo({ top: place.top, behavior: 'instant' });
  }, [placeName]);
  const keep = placeName ? () => keepPlace(placeName, { left: listRef.current?.scrollLeft ?? 0, top: window.scrollY }) : undefined;

  const page = (direction: 1 | -1) => {
    const list = listRef.current;
    if (!list) return;
    const reduce = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    list.scrollBy({ left: direction * (isRTL ? -1 : 1) * list.clientWidth * PAGE_FRACTION, behavior: reduce ? 'auto' : 'smooth' });
  };

  return (
    <section
      className={className ? `hr ${className}` : 'hr'}
      aria-labelledby={headingId}
      data-testid={testId}
      {...data}
    >
      <div className="hr-head">
        <span className="hr-badge" aria-hidden="true">
          <Icon />
        </span>
        <div className="hr-heading">
          <h2 id={headingId} className="hr-title street-plate">
            {headingHref
              ? <Link href={headingHref} className="hr-title-link"><span className="hr-title-text">{heading}</span><ChevronRight aria-hidden="true" /></Link>
              : <span className="hr-title-text">{heading}</span>}
          </h2>
          {subtitle && <p className="hr-sub street-plate">{subtitle}</p>}
        </div>
        <span className="hr-rule" aria-hidden="true" />
        {all && (
          <Link href={all.href} className="hr-all" aria-label={all.name} data-testid="home-rail-all">
            {all.label}
            <ChevronRight aria-hidden="true" />
          </Link>
        )}
      </div>
      {count > 0 && <div className="hr-track" data-more-start={edges.start ? undefined : ''} data-more-end={edges.end ? undefined : ''}>
        <button type="button" data-keep-clicks="" className="hr-nav" data-side="start" onClick={() => page(-1)} disabled={edges.start} aria-label={previousLabel}>
          <ChevronLeft aria-hidden="true" />
        </button>
        <ul ref={listRef} className="hr-list" onScroll={measure} onClickCapture={keep} data-testid="home-rail-list">
          {children}
        </ul>
        <button type="button" data-keep-clicks="" className="hr-nav" data-side="end" onClick={() => page(1)} disabled={edges.end} aria-label={nextLabel}>
          <ChevronRight aria-hidden="true" />
        </button>
      </div>}
      {below}
    </section>
  );
}
