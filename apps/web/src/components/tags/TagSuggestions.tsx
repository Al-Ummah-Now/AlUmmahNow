'use client';

/**
 * What the tag field suggests, under its box. It takes the height of one group from the first paint, so nothing on the
 * page moves when suggestions arrive: the first group in fills that row with one line of tags, and what comes after
 * (more groups, more lines) waits behind "Show more" until the person opens it or uses the field.
 */
import { useEffect, useRef } from 'react';
import { tagFieldTranslations, tagKey } from '@al-ummah/shared-types';
import { useLanguage } from '@/hooks/useLanguage';
import { TagOffers, type TagOffer } from './TagOffers';

export interface SuggestionGroup {
  id: string;
  title: string;
  offers: TagOffer[];
  /** Shown at a time; the next ones follow as these are added or dismissed */
  most?: number;
  addAll?: boolean;
  onAdd: (tags: string[]) => void;
}

interface TagSuggestionsProps {
  groups: SuggestionGroup[];
  open: boolean;
  onOpen: () => void;
  /** More is being looked for: said beside the first group's title, or beside `pendingTitle` while there is none */
  pending?: string;
  pendingTitle: string;
  /** Every answer is in: with no group a short line says when suggestions come */
  empty: boolean;
  onDismiss: (tag: string) => void;
  testId: string;
}

export function TagSuggestions({ groups, open, onOpen, pending, pendingTitle, empty, onDismiss, testId }: TagSuggestionsProps) {
  const { lang } = useLanguage();
  const root = useRef<HTMLDivElement>(null);
  const filled = groups.filter((group) => group.offers.length > 0);
  // The group that came first keeps the first place, before and after opening: nothing moves under a finger
  const lead = useRef<string | null>(null);
  if (!filled.some((group) => group.id === lead.current)) lead.current = filled[0]?.id ?? null;
  // A tag is in one group: the one further up, so the tags already on screen stay when a later answer has them too
  const seen = new Set<string>();
  const shown = [...filled]
    .sort((a, b) => Number(b.id === lead.current) - Number(a.id === lead.current))
    .map(({ most, offers, ...group }) => {
      const own = offers.filter((offer) => !seen.has(tagKey(offer.tag))).slice(0, most);
      own.forEach((offer) => seen.add(tagKey(offer.tag)));
      return { ...group, offers: own };
    })
    .filter((group) => group.offers.length > 0);

  // "Show more" goes once pressed: the focus goes to the first tag it showed
  const next = useRef<number | null>(null);
  useEffect(() => {
    if (!open || next.current === null) return;
    root.current?.querySelectorAll<HTMLElement>('.tag-offer-add')[next.current]?.focus({ preventScroll: true });
    next.current = null;
  }, [open]);
  const more = () => {
    next.current = root.current?.querySelectorAll('.tag-offer:not(.invisible) .tag-offer-add').length ?? null;
    onOpen();
  };

  return (
    <div ref={root} className="tag-offers mt-2" data-testid={`${testId}-suggestions`}>
      {(open ? shown : shown.slice(0, 1)).map(({ id, ...group }, i) => (
        <TagOffers key={id} {...group} onDismiss={onDismiss} pending={i === 0 ? pending : undefined} oneLine={!open} more={shown.length > 1} onMore={more} testId={`${testId}-${id}`} />
      ))}
      {!shown.length && pending && <TagOffers title={pendingTitle} offers={[]} onAdd={() => {}} pending={pending} oneLine={!open} testId={`${testId}-from-video`} />}
      {!shown.length && !pending && empty && <p className="flex min-h-9 items-center text-xs text-[var(--fanous-color-text-secondary)]" data-testid={`${testId}-later`}>{tagFieldTranslations(lang).later}</p>}
    </div>
  );
}
