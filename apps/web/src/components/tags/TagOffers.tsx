'use client';

/** Tags offered under the box (never added by themselves): one tap adds one, "Add all" adds the row. */
import { Plus, X } from 'lucide-react';
import { fillTemplate, tagFieldTranslations, type TagLanguage } from '@al-ummah/shared-types';
import { useLanguage } from '@/hooks/useLanguage';

export interface TagOffer {
  tag: string;
  language: TagLanguage;
  /** Beside the tag, such as its language */
  note?: string;
  /** Where it came from: the tooltip, and read after the name */
  about?: string;
}

interface TagOffersProps {
  title: string;
  offers: TagOffer[];
  onAdd: (tags: string[]) => void;
  onDismiss: (tag: string) => void;
  /** Said quietly while more are being looked for */
  pending?: string;
  testId: string;
}

export function TagOffers({ title, offers, onAdd, onDismiss, pending, testId }: TagOffersProps) {
  const { lang } = useLanguage();
  const t = tagFieldTranslations(lang);
  if (!offers.length && !pending) return null;
  return (
    <section className="mt-2" aria-label={title} data-testid={testId}>
      <div className="flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1">
        <h4 className="text-xs font-semibold text-[var(--fanous-color-text-secondary)]">{title}</h4>
        {offers.length > 1 && (
          <button type="button" className="b b-ghost b-sm" onClick={() => onAdd(offers.map((o) => o.tag))} data-testid={`${testId}-add-all`}>{t.addAll}</button>
        )}
        {pending && <span role="status" className="text-xs text-[var(--fanous-color-text-secondary)]" data-testid={`${testId}-pending`}>{pending}</span>}
      </div>
      <ul className="mt-1 flex flex-wrap gap-2">
        {offers.map((offer) => (
          <li key={offer.tag} className="tag-offer" data-testid={`${testId}-item`}>
            <button
              type="button"
              className="tag-offer-add"
              onClick={() => onAdd([offer.tag])}
              title={[offer.tag, offer.about].filter(Boolean).join(' · ')}
              aria-label={[fillTemplate(lang, t.add, { tag: offer.tag }), offer.note, offer.about].filter(Boolean).join(', ')}
            >
              <Plus aria-hidden="true" className="h-4 w-4 shrink-0" />
              <bdi lang={offer.language} className="truncate">{offer.tag}</bdi>
              {offer.note && <span className="shrink-0 text-[var(--fanous-color-text-secondary)]">· {offer.note}</span>}
            </button>
            <button type="button" className="tag-x" onClick={() => onDismiss(offer.tag)} aria-label={fillTemplate(lang, t.dismiss, { tag: offer.tag })}>
              <X aria-hidden="true" className="h-3.5 w-3.5" />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
