'use client';

import { formatNumber } from '@al-ummah/shared-types';
import { useCallback, useMemo, useState } from 'react';
import { Plus } from 'lucide-react';
import { Autocomplete, type AutocompleteOption, type AutocompletePage } from '@/components/ui/Autocomplete';
import { useLanguage } from '@/hooks/useLanguage';
import { ComposerAvatar } from '@/components/comments-shared/ComposerAvatar';
import { fetchInitialSuggestions, fetchSuggestions, suggestionLabel } from '@/lib/search/suggest-client';
import type { SearchSuggestion } from '@al-ummah/shared-types';
import { SelectedList, type PickedItem } from './SelectedList';

import { joinMeta } from '@/lib/i18n/meta-separator';
const MIN_QUERY = 2;
/** Channels per page before anything is typed */
const INITIAL_PAGE = 20;

interface ChannelPickerProps {
  /** This channel: it can't feature itself */
  channelId: string;
  value: PickedItem[];
  onChange: (items: PickedItem[]) => void;
  max: number;
  testId: string;
  label: string;
}

/**
 * Opens with the most viewed channels (paged on scroll), then finds channels
 * as you type (name or @handle, from the search index's suggestions); add them
 * in order. Already featured channels are marked. Suggestions only include
 * listable channels; the API checks again on save.
 */
export function ChannelPicker({ channelId, value, onChange, max, testId, label }: ChannelPickerProps) {
  const { t, lang } = useLanguage();
  const f = t.channelSections.form;
  const [query, setQuery] = useState('');

  const selectedIds = useMemo(() => new Set(value.map((v) => v.id)), [value]);
  const full = value.length >= max;

  const toOption = useCallback((s: SearchSuggestion): AutocompleteOption => ({
    id: s.id!,
    label: suggestionLabel(s, lang),
    subtitle: s.subtitle,
    keywords: [s.handle, s.text],
    thumbnailUrl: s.thumbnailUrl,
    thumbnailShape: 'round' as const,
    // no picture: the first letter of the name shown
    icon: <ComposerAvatar name={suggestionLabel(s, lang)} as="channel" className="h-8 w-8" testId="suggestion-letter" />,
    value: { id: s.id!, label: suggestionLabel(s, lang), thumbnailUrl: s.thumbnailUrl, round: true } satisfies PickedItem,
  }), [lang]);

  const load = useCallback(async (q: string, signal: AbortSignal): Promise<AutocompleteOption[]> => {
    const found = await fetchSuggestions(q.replace(/^@+/, ''), { types: ['channel'], limit: 10, signal });
    return found.filter((s) => s.id && s.id !== channelId).map(toOption);
  }, [channelId, toOption]);

  // Before anything is typed: the most viewed channels, a page at a time
  const loadInitial = useCallback(async (cursor: string | null, signal: AbortSignal): Promise<AutocompletePage> => {
    const page = await fetchInitialSuggestions({ types: ['channel'], limit: INITIAL_PAGE, offset: Number(cursor) || 0, signal });
    return { options: page.items.filter((s) => s.id && s.id !== channelId).map(toOption), next: page.next === null ? null : String(page.next) };
  }, [channelId, toOption]);

  return (
    <div className="space-y-3">
      <SelectedList items={value} onChange={onChange} testId={`${testId}-selected`} />
      <p className="text-xs text-muted-foreground" aria-live="polite">
        {full ? f.maxReached : f.selectedCount.replace('{count}', formatNumber(lang, value.length)).replace('{max}', formatNumber(lang, max))}
      </p>
      <Autocomplete
        mode="inline"
        value={query}
        onValueChange={setQuery}
        load={load}
        loadInitial={loadInitial}
        loadKey={channelId}
        emptyText={f.noChannelsFound}
        minChars={MIN_QUERY}
        keepOpenOnSelect
        onSelect={(option) => {
          const item = option.value as PickedItem;
          if (!selectedIds.has(item.id) && !full) onChange([...value, item]);
        }}
        decorate={(option) => ({
          selected: selectedIds.has(option.id),
          disabled: selectedIds.has(option.id) || full,
          // Already featured: marked, not added twice
          subtitle: selectedIds.has(option.id) ? joinMeta(lang, [t.autocomplete.alreadyAdded, option.subtitle], '·') : option.subtitle,
        })}
        label={f.searchChannels}
        listLabel={label}
        testId={`${testId}-search`}
        popupTestId={`${testId}-options`}
        optionTestId={() => `${testId}-option`}
        inputProps={{ type: 'search', placeholder: f.searchChannels, 'aria-describedby': `${testId}-hint` }}
        inputClassName="h-9 w-full rounded-md border border-input bg-transparent ps-3 pe-3 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        renderTrailing={(option) => (selectedIds.has(option.id) ? null : <Plus className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />)}
      />
      <p id={`${testId}-hint`} className="text-xs text-muted-foreground">
        {f.searchChannelsHint}
      </p>
    </div>
  );
}
