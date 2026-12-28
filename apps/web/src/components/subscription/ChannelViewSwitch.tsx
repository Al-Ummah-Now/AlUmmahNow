'use client';
import { LayoutGrid, List } from 'lucide-react';
import { useLanguage } from '@/hooks/useLanguage';
import type { ChannelView } from '@/lib/subscriptions/view-choice';

/** Grid or list: one group of two named choices. The names leave a phone's row, the icons and labels stay. */
export function ChannelViewSwitch({ view, onChange }: { view: ChannelView; onChange: (view: ChannelView) => void }) {
  const s = useLanguage().t.subscriptions;
  const choices = [
    { value: 'grid', label: s.viewGrid, Icon: LayoutGrid },
    { value: 'list', label: s.viewList, Icon: List },
  ] as const;
  return (
    <div role="group" aria-label={s.viewLabel} className="view-switch" data-testid="subscriptions-view">
      {choices.map(({ value, label, Icon }) => (
        <button key={value} type="button" aria-label={label} title={label} aria-pressed={view === value} onClick={() => onChange(value)} data-testid={`subscriptions-view-${value}`}>
          <Icon aria-hidden="true" /><span>{label}</span>
        </button>
      ))}
    </div>
  );
}
