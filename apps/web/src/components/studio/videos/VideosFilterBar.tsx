'use client';

/**
 * Studio Videos' one filter bar (owner 2026-12-15: "you have 2 sets of filters instead of one ...
 * combine the two sets", and it must not be crowded). Spec: docs/studio/VIDEO-FILTERS.md.
 *
 * YouTube Studio's model: one Filter button whose menu holds every category (Status first, with its
 * counts, then each filter), the search, and only the filters that are set as small chips that reopen
 * their choices or × to remove; Clear all only while something is set. Sort is its own small control.
 * On a phone the bar is the search and one "Filters (n)" button; status, filters and sort are in its
 * sheet. Everything lives in the URL (VideosTab's update).
 *
 * Selected state is the shared one (lib/studio/filter-state.ts, theme/system.css .aun-filter): a chip
 * and the phone button while any is set carry data-active; a choice in the sheet is aria-pressed; a
 * menu item is checked.
 */

import { ArrowUpDown, Check, ListFilter, X } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { DURATION_FILTER_MINUTES, fillTemplate, numberFormat, type StudioVideoStatus } from '@al-ummah/shared-types';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { useLanguage } from '@/hooks/useLanguage';
import { bulkCaptionTitleText } from '@/lib/bulk-caption-title-text';
import type { StudioCounts } from '@/lib/studio/content-client';
import {
  activeVideoFilters,
  clearAllVideoFilters,
  clearVideoFilter,
  filterToggle,
  filterValue,
  isVideoFlag,
  type VideoFilterKey,
  type VideoFlagKey,
} from '@/lib/studio/filter-state';
import { DURATIONS, SORTS, TYPES, UPLOADED, VISIBILITY, type VideosQuery, type VideosStatus } from '@/lib/studio/videos';
import { cn } from '@/lib/utils';

const STATUSES: StudioVideoStatus[] = ['published', 'scheduled', 'drafts', 'processing', 'in_review', 'not_approved', 'failed'];
type ChoiceKey = Exclude<VideoFilterKey, VideoFlagKey>;
const CHOICE_KEYS: readonly ChoiceKey[] = ['visibility', 'type', 'duration', 'uploaded', 'category', 'language'];

/** Languages a creator can filter by, each named in its own language. */
export const FILTER_LANGUAGES = [
  { value: 'ar', label: 'العربية' },
  { value: 'en', label: 'English' },
  { value: 'ur', label: 'اردو' },
  { value: 'fr', label: 'Français' },
] as const;

export interface FilterOption { value: string; label: string }

interface Props {
  locale: string;
  query: VideosQuery;
  update: (changes: Partial<VideosQuery>) => void;
  counts: StudioCounts | null;
  search: string;
  onSearch: (value: string) => void;
  /** The channel's categories as options (pickerCategories, labelled in the page's language). */
  categories: FilterOption[];
  /** Recently deleted is offered to roles that can delete. */
  canSeeTrash: boolean;
  /** The title-suggestion filter is offered to roles that can bulk edit, outside the calendar. */
  canFilterTitleSuggestion: boolean;
}

/** Menu row with a leading check for the chosen value (logical sides, so Arabic mirrors). */
function CheckRow({ checked, children }: { checked: boolean; children: ReactNode }) {
  return (
    <>
      <Check aria-hidden className={cn('size-4 shrink-0', checked ? 'opacity-100' : 'opacity-0')} />
      <span className="min-w-0 flex-1">{children}</span>
    </>
  );
}

const focusRing = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--fanous-color-primary-edge)]';

export function VideosFilterBar({ locale, query, update, counts, search, onSearch, categories, canSeeTrash, canFilterTitleSuggestion }: Props) {
  const { t } = useLanguage();
  const text = t.studio.videos;
  const f = text.filters;
  const captionText = bulkCaptionTitleText(locale);
  const numberFmt = numberFormat(locale);
  const [sheetOpen, setSheetOpen] = useState(false);

  const countOf = (key: VideosStatus | 'duplicates') => {
    if (!counts || key === 'deleted') return '';
    const value = (counts as Record<string, number | undefined>)[key];
    return ` (${numberFmt.format(value ?? 0)})`;
  };
  const statusLabel = (status: VideosStatus) => (status === 'deleted' ? text.trash.tab : text.statuses[status]);
  // All first and the default (owner 2026-12-15); Recently deleted stays apart from All
  const statuses: VideosStatus[] = ['all', ...STATUSES, 'needs_attention', ...(canSeeTrash ? ['deleted' as const] : [])];
  /** Picking the chosen status again turns it off: back to All (owner: a selected filter must deselect). */
  const pickStatus = (status: VideosStatus) => update({ status: query.status === status ? 'all' : status });
  /** Picking the chosen value again turns it off: back to All/Any. */
  const pickValue = (key: ChoiceKey, value: string) => update({ [key]: query[key] === value ? options[key][0].value : value } as Partial<VideosQuery>);

  /** The choices of each filter, "All" first (its default). */
  const options: Record<ChoiceKey, FilterOption[]> = {
    visibility: VISIBILITY.map((value) => ({ value, label: value === 'all' ? f.any : f[value] })),
    type: TYPES.map((value) => ({ value, label: value === 'all' ? f.any : f[value] })),
    duration: DURATIONS.map((value) => ({
      value,
      label: value === 'all' ? f.any
        : value === 'short' ? fillTemplate(locale, f.short, { max: DURATION_FILTER_MINUTES.medium })
          : value === 'medium' ? fillTemplate(locale, f.medium, { min: DURATION_FILTER_MINUTES.medium, max: DURATION_FILTER_MINUTES.long })
            : fillTemplate(locale, f.long, { min: DURATION_FILTER_MINUTES.long }),
    })),
    uploaded: UPLOADED.map((value) => ({ value, label: value === 'all' ? f.any : f[`uploaded${value}`] })),
    category: [{ value: '', label: f.any }, ...categories],
    language: [{ value: '', label: f.any }, ...FILTER_LANGUAGES],
  };
  const flagName = (key: VideoFlagKey) => (key === 'duplicates' ? f.duplicates : captionText.filter);
  const flags: VideoFlagKey[] = ['duplicates', ...(canFilterTitleSuggestion ? ['hasTitleSuggestion' as const] : [])];
  const valueLabel = (key: ChoiceKey) => options[key].find((option) => option.value === query[key])?.label ?? query[key];

  const filters = activeVideoFilters(query).filter((key) => key !== 'hasTitleSuggestion' || canFilterTitleSuggestion);
  const statusSet = query.status !== 'all';
  const activeCount = filters.length + (statusSet ? 1 : 0);
  const anythingToClear = activeCount > 0 || !!query.q;
  const clearAll = () => {
    onSearch('');
    update(clearAllVideoFilters());
  };
  const toggleFlag = (key: VideoFlagKey) => update({ [key]: query[key] ? undefined : 'true' } as Partial<VideosQuery>);

  // Menu pieces, shared by the Filter menu and each chip's own menu
  const statusItems = statuses.map((status) => (
    <DropdownMenuItem key={status} role="menuitemradio" aria-checked={query.status === status} data-testid={`studio-status-${status}`}
      className="min-h-11" onSelect={() => pickStatus(status)}>
      <CheckRow checked={query.status === status}>{statusLabel(status)}{countOf(status)}</CheckRow>
    </DropdownMenuItem>
  ));
  const valueItems = (key: ChoiceKey) => options[key].map((option) => (
    <DropdownMenuItem key={option.value || 'any'} role="menuitemradio" aria-checked={query[key] === option.value}
      data-testid={`studio-filter-${key}-${option.value || 'any'}`} className="min-h-11"
      onSelect={() => pickValue(key, option.value)}>
      <CheckRow checked={query[key] === option.value}>{option.label}</CheckRow>
    </DropdownMenuItem>
  ));
  const subTrigger = 'min-h-11 gap-2 rtl:[&>svg:last-child]:rotate-180';

  const filterMenu = (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" className="min-h-11 gap-1.5 whitespace-nowrap" data-testid="studio-filter-add" aria-label={f.addMore}>
          <ListFilter aria-hidden className="size-4" />
          {f.add}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-56">
        <DropdownMenuSub>
          <DropdownMenuSubTrigger className={subTrigger} data-testid="studio-filter-status">
            <span className="flex-1">{f.status}</span>
            {statusSet && <span className="text-xs text-muted-foreground">{statusLabel(query.status)}</span>}
          </DropdownMenuSubTrigger>
          <DropdownMenuPortal><DropdownMenuSubContent className="max-h-96 min-w-56 overflow-y-auto">{statusItems}</DropdownMenuSubContent></DropdownMenuPortal>
        </DropdownMenuSub>
        <DropdownMenuSeparator />
        {CHOICE_KEYS.map((key) => (
          <DropdownMenuSub key={key}>
            <DropdownMenuSubTrigger className={subTrigger} data-testid={`studio-filter-${key}`}>
              <span className="flex-1">{f[key]}</span>
              {query[key] !== options[key][0].value && <span className="text-xs text-muted-foreground">{valueLabel(key)}</span>}
            </DropdownMenuSubTrigger>
            <DropdownMenuPortal><DropdownMenuSubContent className="max-h-80 min-w-48 overflow-y-auto">{valueItems(key)}</DropdownMenuSubContent></DropdownMenuPortal>
          </DropdownMenuSub>
        ))}
        <DropdownMenuSeparator />
        {flags.map((key) => (
          <DropdownMenuItem key={key} role="menuitemcheckbox" aria-checked={!!query[key]} className="min-h-11"
            data-testid={key === 'hasTitleSuggestion' ? 'studio-has-caption-title' : 'studio-filter-duplicates'}
            onSelect={() => toggleFlag(key)}>
            <CheckRow checked={!!query[key]}>{flagName(key)}{key === 'duplicates' ? countOf('duplicates') : ''}</CheckRow>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  /** One set filter: its text reopens its choices (a yes/no filter has none), × removes it. */
  const chip = (id: string, label: string, onRemove: () => void, menu?: ReactNode) => (
    <span key={id} {...filterValue(true, 'inline-flex min-h-9 items-center rounded-full ps-1 text-sm')} data-testid={`studio-filter-chip-${id}`}>
      {menu ? (
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <button type="button" aria-label={fillTemplate(locale, f.change, { filter: label })} className={cn('inline-flex min-h-9 items-center whitespace-nowrap rounded-full ps-2', focusRing)}>
              {label}
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-80 min-w-48">{menu}</DropdownMenuContent>
        </DropdownMenu>
      ) : (
        <span className="whitespace-nowrap ps-2">{label}</span>
      )}
      <button type="button" aria-label={fillTemplate(locale, f.remove, { filter: label })} data-testid={`studio-filter-remove-${id}`}
        onClick={onRemove} className={cn('grid size-8 place-items-center rounded-full hover:bg-[var(--m-hover)]', focusRing)}>
        <X aria-hidden className="size-3.5" />
      </button>
    </span>
  );
  const chips = [
    ...(statusSet ? [chip('status', fillTemplate(locale, f.chip, { filter: f.status, value: statusLabel(query.status) }), () => update({ status: 'all' }), statusItems)] : []),
    ...filters.map((key) => (isVideoFlag(key)
      ? chip(key, flagName(key), () => update(clearVideoFilter(key)))
      : chip(key, fillTemplate(locale, f.chip, { filter: f[key], value: valueLabel(key) }), () => update(clearVideoFilter(key)), valueItems(key)))),
  ];

  const searchBox = (
    <Input
      type="search"
      // auto only once there is text: an empty box follows the page, so the Arabic placeholder
      // sits at the start (right), not on the left (auto resolves an empty value to left to right)
      dir={search ? 'auto' : undefined}
      value={search}
      onChange={(event) => onSearch(event.target.value)}
      // Short, so it never clips when chips narrow the box; the full wording is its name
      placeholder={f.search}
      aria-label={text.searchPlaceholder}
      data-testid="studio-videos-search"
      className="min-h-11 w-full"
    />
  );

  const sortMenu = (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" className="min-h-11 gap-1.5 whitespace-nowrap px-3" data-testid="studio-filter-sort" data-sort={query.sort}
          aria-label={`${f.sort}: ${f[query.sort]}`} title={`${f.sort}: ${f[query.sort]}`}>
          <ArrowUpDown aria-hidden className="size-4" />
          <span>{f[query.sort]}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-48">
        {SORTS.map((sort) => (
          <DropdownMenuItem key={sort} role="menuitemradio" aria-checked={query.sort === sort} data-testid={`studio-sort-${sort}`}
            className="min-h-11" onSelect={() => update({ sort })}>
            <CheckRow checked={query.sort === sort}>{f[sort]}</CheckRow>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  /** One group of the phone sheet: every choice a pill, pressed or not ("All" included). */
  const sheetGroup = (id: string, legend: string, choices: Array<{ value: string; label: string; pressed: boolean; pick: () => void }>) => (
    <fieldset key={id} className="space-y-2">
      <legend className="text-sm font-semibold text-foreground">{legend}</legend>
      <div className="flex flex-wrap gap-2">
        {choices.map((choice) => (
          <Button key={choice.value || 'any'} type="button" variant="outline" {...filterToggle(choice.pressed, 'min-h-11 rounded-full')}
            data-testid={`studio-sheet-${id}-${choice.value || 'any'}`} onClick={choice.pick}>
            {choice.label}
          </Button>
        ))}
      </div>
    </fieldset>
  );

  return (
    <div role="search" aria-label={f.bar} className="mb-4" data-testid="studio-videos-filter-bar" data-status={query.status}>
      {/* Desktop: Filter, search, chips, Clear all … Sort, one line with up to three chips.
          Phone: the search and one Filters (n) button; the rest is in the sheet. */}
      <div className="flex items-center gap-2 md:flex-wrap md:gap-1.5">
        <div className="hidden md:contents">{filterMenu}</div>
        <div className="min-w-0 flex-1 md:min-w-24 md:max-w-64">{searchBox}</div>
        <div className="hidden md:contents">
          {chips}
          {anythingToClear && <Button variant="ghost" onClick={clearAll} className="min-h-11 px-2.5" data-testid="studio-filter-clear">{f.clearAll}</Button>}
          <div className="ms-auto shrink-0">{sortMenu}</div>
        </div>
        <Button variant="outline" {...filterValue(activeCount > 0, 'min-h-11 shrink-0 gap-1.5 md:hidden')} onClick={() => setSheetOpen(true)}
          aria-haspopup="dialog" data-testid="studio-videos-filters-toggle">
          <ListFilter aria-hidden className="size-4" />
          {activeCount > 0 ? fillTemplate(locale, f.expandActive, { count: numberFmt.format(activeCount) }) : f.expand}
        </Button>
      </div>

      <Dialog open={sheetOpen} onOpenChange={setSheetOpen}>
        <DialogContent data-testid="studio-videos-filter-sheet"
          className="bottom-0 top-auto left-0 max-h-[85dvh] max-w-none translate-x-0 translate-y-0 overflow-y-auto rounded-b-none p-4 pb-6 data-[state=closed]:slide-out-to-left-0 data-[state=closed]:slide-out-to-top-full data-[state=open]:slide-in-from-left-0 data-[state=open]:slide-in-from-top-full">
          <DialogTitle>{activeCount > 0 ? `${f.sheetTitle} (${numberFmt.format(activeCount)})` : f.sheetTitle}</DialogTitle>
          <div className="space-y-5">
            {sheetGroup('status', f.status, statuses.map((status) => ({
              value: status, label: `${statusLabel(status)}${countOf(status)}`, pressed: query.status === status, pick: () => pickStatus(status),
            })))}
            {CHOICE_KEYS.map((key) => sheetGroup(key, f[key], options[key].map((option) => ({
              value: option.value, label: option.label, pressed: query[key] === option.value, pick: () => pickValue(key, option.value),
            }))))}
            <div className="flex flex-wrap gap-2">
              {flags.map((key) => (
                <Button key={key} type="button" variant="outline" {...filterToggle(!!query[key], 'min-h-11 rounded-full')} data-testid={`studio-sheet-${key}`}
                  onClick={() => toggleFlag(key)}>
                  {flagName(key)}{key === 'duplicates' ? countOf('duplicates') : ''}
                </Button>
              ))}
            </div>
            {sheetGroup('sort', f.sort, SORTS.map((sort) => ({ value: sort, label: f[sort], pressed: query.sort === sort, pick: () => update({ sort }) })))}
          </div>
          <div className="flex items-center justify-between gap-2 border-t pt-3">
            <Button variant="ghost" className="min-h-11" disabled={!anythingToClear} onClick={clearAll} data-testid="studio-sheet-clear">{f.clearAll}</Button>
            <Button className="min-h-11" onClick={() => setSheetOpen(false)} data-testid="studio-sheet-done">{f.done}</Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
