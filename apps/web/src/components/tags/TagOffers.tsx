'use client';

/** Tags offered under the box (never added by themselves): one tap adds one, "Add all" adds the row where that makes sense. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { fillTemplate, tagFieldTranslations, type TagLanguage } from '@al-ummah/shared-types';
import { useLanguage } from '@/hooks/useLanguage';

export interface TagOffer {
  tag: string;
  language: TagLanguage | null;
  /** Beside the tag, such as its language */
  note?: string;
  /** Where it came from: the tooltip, and read after the name */
  about?: string;
}

interface TagOffersProps {
  title: string;
  offers: TagOffer[];
  onAdd: (tags: string[]) => void;
  /** Without it the tags can't be dismissed (a list to choose from) */
  onDismiss?: (tag: string) => void;
  /** Offer "Add all" too: for tags about this very item */
  addAll?: boolean;
  /** Accessible name of a tag's button, with {tag}; default "Add tag {tag}" */
  addLabel?: string;
  /** Said quietly while more are being looked for */
  pending?: string;
  /** One line of tags, in the same height always; the rest wait behind `onMore` (its button shows when a tag does not fit, or with `more`) */
  oneLine?: boolean;
  more?: boolean;
  onMore?: () => void;
  testId: string;
}

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

/** How many of a wrapped list's items stand on its first line. */
function useFirstLine(on: boolean, signature: string) {
  const list = useRef<HTMLUListElement>(null);
  const [fits, setFits] = useState(Infinity);
  useIsomorphicLayoutEffect(() => {
    const el = list.current;
    if (!on || !el) return;
    const measure = () => {
      const items = Array.from(el.children) as HTMLElement[];
      const next = items.findIndex((item) => item.offsetTop > items[0]!.offsetTop);
      setFits(next < 0 ? Infinity : next);
    };
    measure();
    let live = true;
    // The page's font changes the widths
    void document.fonts?.ready.then(() => { if (live) measure(); });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(el);
    return () => {
      live = false;
      observer?.disconnect();
    };
  }, [on, signature]);
  return { list, fits: on ? fits : Infinity };
}

export function TagOffers({ title, offers, onAdd, onDismiss, addAll, addLabel = '', pending, oneLine = false, more = false, onMore, testId }: TagOffersProps) {
  const { lang } = useLanguage();
  const t = tagFieldTranslations(lang);
  const { list, fits } = useFirstLine(oneLine, offers.map((o) => o.tag).join('\n'));
  const waiting = oneLine && (more || fits < offers.length);
  if (!offers.length && !pending) return null;
  return (
    <section className={oneLine ? undefined : 'mt-2 first:mt-0'} aria-label={title} data-testid={testId}>
      <div className={`flex items-center gap-x-3 ${oneLine ? 'h-9' : 'min-h-9 flex-wrap gap-y-1'}`}>
        <h4 dir="auto" className={`own-dir text-xs font-semibold text-[var(--fanous-color-text-secondary)] ${oneLine ? 'min-w-0 truncate' : ''}`} title={oneLine ? title : undefined}>{title}</h4>
        {/* Never for tags that are not on screen */}
        {addAll && offers.length > 1 && fits >= offers.length && (
          <button type="button" className="b b-ghost b-sm" onClick={() => onAdd(offers.map((o) => o.tag))} data-testid={`${testId}-add-all`}>{t.addAll}</button>
        )}
        {pending && <span role="status" className="shrink-0 text-xs text-[var(--fanous-color-text-secondary)]" data-testid={`${testId}-pending`}>{pending}</span>}
        {waiting && <button type="button" className="b b-ghost b-sm ms-auto shrink-0" aria-expanded={false} onClick={onMore} data-testid={`${testId}-more`}>{t.showMore}</button>}
      </div>
      <ul ref={list} className={`mt-1 flex flex-wrap gap-2 ${oneLine ? 'tag-offers-line' : ''}`}>
        {offers.map((offer, i) => (
          // Past the first line it keeps its place and is out of sight, of the Tab order and of a screen reader's way
          <li key={offer.tag} className={`tag-offer ${i >= fits ? 'invisible' : ''}`} data-testid={`${testId}-item`}>
            <button
              type="button"
              className="tag-offer-add"
              onClick={() => onAdd([offer.tag])}
              title={[offer.tag, offer.about].filter(Boolean).join(' · ')}
              aria-label={[fillTemplate(lang, addLabel || t.add, { tag: offer.tag }), offer.note, offer.about].filter(Boolean).join(', ')}
            >
              <Plus aria-hidden="true" className="h-4 w-4 shrink-0" />
              <bdi lang={offer.language ?? undefined} className="truncate">{offer.tag}</bdi>
              {offer.note && <span className="shrink-0 text-[var(--fanous-color-text-secondary)]">· {offer.note}</span>}
            </button>
            {onDismiss && (
              <button type="button" className="tag-x" onClick={() => onDismiss(offer.tag)} aria-label={fillTemplate(lang, t.dismiss, { tag: offer.tag })}>
                <X aria-hidden="true" className="h-3.5 w-3.5" />
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
