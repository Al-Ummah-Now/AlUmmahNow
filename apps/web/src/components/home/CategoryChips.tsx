'use client';

/**
 * The category chips at the top of Home (Epic 29.11, #372): All, then the videos admin's categories in its
 * order. One row: what doesn't fit is in More (PriorityStrip), and the picked chip is always in the row. No row at
 * all without a category to pick (the admin hides them from viewers): never a lone All. While it is not known yet
 * (`pending`) the row's place is kept, so nothing under it moves when the chips come.
 */
import { PriorityStrip } from '@/components/ui/PriorityStrip';
import { useLanguage } from '@/hooks/useLanguage';
import type { WebVideoCategory } from '@/lib/api/categories';

const ALL = 'all';

export function CategoryChips({ categories, pending = false, picked, onPick }: { categories: WebVideoCategory[]; pending?: boolean; picked: string | null; onPick: (category: string | null) => void }) {
  const { t, lang } = useLanguage();
  if (pending) {
    return (
      <div className="invisible mb-4 flex" aria-hidden="true" data-testid="home-chips-place">
        <button type="button" className="chip whitespace-nowrap" tabIndex={-1}>{t.homeFeed.all}</button>
      </div>
    );
  }
  if (categories.length === 0) return null;
  const items = [
    { id: ALL, label: t.homeFeed.all, current: picked === null },
    ...categories.map((c) => ({ id: c.value, label: lang === 'ar' ? c.label.ar : c.label.en, current: picked === c.value })),
  ];
  const pick = (id: string) => onPick(id === ALL ? null : id);
  return (
    <PriorityStrip
      items={items}
      testId="home-chips-strip"
      className="mb-4 flex-none!"
      moreLabel={t.common.moreTabs}
      menuLabel={t.homeFeed.chipsLabel}
      moreClassName="chip"
      onSelect={(item) => pick(item.id)}
      rowProps={{ role: 'group', 'aria-label': t.homeFeed.chipsLabel, 'data-testid': 'home-chips', className: 'gap-2' }}
      renderItem={(item) => (
        <button key={item.id} type="button" data-keep-clicks="" className="chip whitespace-nowrap" aria-pressed={item.current} onClick={() => pick(item.id)} data-testid={`home-chip-${item.id}`}>
          {item.label}
        </button>
      )}
    />
  );
}
