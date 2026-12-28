'use client';

/**
 * The Collaborators field of upload and edit: a search box, then one row per channel in the order viewers
 * see. Each row holds its state, whether that channel may see this video's analytics, and a menu (move, copy
 * link, invite again, remove). The form keeps the rows; nothing is sent before its Save.
 */
import { useCallback, useId, useMemo, useState } from 'react';
import { DndContext, KeyboardSensor, PointerSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { ArrowDown, ArrowUp, Check, Clock, GripVertical, Link2, LogOut, MoreVertical, RotateCcw, Search, Send, X } from 'lucide-react';
import { fillTemplate, formatNumber, type SearchSuggestion } from '@al-ummah/shared-types';
import { ComposerAvatar } from '@/components/comments-shared/ComposerAvatar';
import { VerifiedBadge } from '@/components/VerifiedBadge';
import { Autocomplete, type AutocompleteOption } from '@/components/ui/Autocomplete';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Switch } from '@/components/common/Switch';
import { hintClass, labelClass } from '@/components/bulkEdit/RenameFields';
import { useLanguage } from '@/hooks/useLanguage';
import { formatHandle } from '@/lib/channel-url';
import { holdsPlace, moveRow, openFirst, type CollaboratorRow, type RowState } from '@/lib/collaborations/field';
import { joinMeta } from '@/lib/i18n/meta-separator';
import { fetchSuggestions, suggestionLabel } from '@/lib/search/suggest-client';
import { cn } from '@/lib/utils';
import { ChannelPicture } from './ChannelPicture';
import { collaborationTexts } from './strings';

const STATE_STYLE: Record<RowState, { icon: typeof Check; className: string }> = {
  new: { icon: Send, className: 'text-foreground ring-1 ring-inset ring-border' },
  waiting: { icon: Clock, className: 'bg-brand-soft text-brand-ink' },
  accepted: { icon: Check, className: 'bg-[color-mix(in_srgb,var(--fanous-color-verified-fill)_16%,var(--fanous-color-surface))] text-[var(--fanous-color-success-text)]' },
  declined: { icon: X, className: 'text-muted-foreground ring-1 ring-inset ring-border' },
  expired: { icon: Clock, className: 'text-muted-foreground ring-1 ring-inset ring-border' },
  withdrawn: { icon: LogOut, className: 'text-muted-foreground ring-1 ring-inset ring-border' },
  refused: { icon: X, className: 'bg-[color-mix(in_srgb,var(--fanous-color-error-fill)_14%,var(--fanous-color-surface))] text-[var(--fanous-color-error-text)]' },
};

export function StateChip({ state }: { state: RowState }) {
  const text = collaborationTexts(useLanguage().lang);
  const { icon: Icon, className } = STATE_STYLE[state];
  return (
    <span data-testid="collab-state" data-state={state} className={cn('inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-medium', className)}>
      <Icon aria-hidden="true" className="size-3.5" />{text.states[state]}
    </span>
  );
}

interface RowProps {
  row: CollaboratorRow;
  sharesAnalytics: boolean;
  index: number;
  last: number;
  onChange: (patch: Partial<CollaboratorRow>) => void;
  onMove: (to: number) => void;
  onRemove: () => void;
  onCopy: () => void;
  canInvite: boolean;
  disabled?: boolean;
}

function Row({ row, sharesAnalytics, index, last, onChange, onMove, onRemove, onCopy, canInvite, disabled }: RowProps) {
  const { t, lang } = useLanguage();
  const text = collaborationTexts(lang);
  const name = row.channel.name;
  const named = (template: string) => fillTemplate(lang, template, { channel: name });
  // A closed or refused row has no place in the order; the API keeps the last closed invitation to look back on
  const live = holdsPlace(row);
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: row.channel.id, disabled: !live || disabled });
  const again = row.state === 'declined' || row.state === 'expired' || row.state === 'withdrawn';
  const help = again || row.state === 'refused' ? text.stateHelp[row.state as keyof typeof text.stateHelp] : null;
  return (
    <li ref={setNodeRef} style={{ transform: CSS.Transform.toString(transform), transition }} data-testid="collab-row" data-state={row.state}
      className={cn('grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-1 py-1.5 sm:grid-cols-[auto_minmax(0,1fr)_auto_auto]', isDragging && 'relative z-10 bg-card shadow-lg')}>
      {live ? <button type="button" {...attributes} {...listeners} disabled={disabled} aria-label={named(text.dragToReorder)} className="-ms-3 grid h-11 w-11 cursor-grab touch-none place-items-center rounded-md text-muted-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing">
        <GripVertical aria-hidden="true" className="size-5" />
      </button> : <span aria-hidden="true" className="-ms-3 size-11" />}
      <div className="flex min-w-0 items-center gap-3">
        <ChannelPicture channel={row.channel} size={40} className={live ? undefined : 'opacity-60'} />
        <div className="min-w-0">
          <p className="flex min-w-0 items-center gap-1 text-sm font-medium text-foreground"><bdi className="line-clamp-2 [overflow-wrap:anywhere] sm:line-clamp-1" title={name}>{name}</bdi>{row.channel.isVerified && <VerifiedBadge className="shrink-0" />}</p>
          {row.channel.handle && <p dir="ltr" className={cn('truncate text-xs text-muted-foreground', lang === 'ar' && 'text-right')}>{formatHandle(row.channel.handle)}</p>}
        </div>
      </div>
      <div className="col-span-2 col-start-2 row-start-2 flex min-h-11! flex-wrap items-center justify-between gap-x-4 gap-y-1 sm:col-span-1 sm:col-start-3 sm:row-start-1 sm:justify-end">
        <StateChip state={row.state} />
        {live && sharesAnalytics && (
          <label className="flex min-h-11! cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <span aria-hidden="true">{t.studio.nav.analytics}</span>
            <Switch checked={row.analytics} disabled={disabled} onCheckedChange={(analytics) => onChange({ analytics })} aria-label={joinMeta(lang, [text.shareAnalytics, name], '·')} />
          </label>
        )}
        {again && <Button type="button" variant="outline" className="min-h-11!" disabled={!canInvite || disabled} onClick={() => onChange({ state: 'new', link: undefined })}><RotateCcw aria-hidden="true" className="size-4" />{text.inviteAgain}</Button>}
        {row.state === 'refused' && <Button type="button" variant="outline" className="min-h-11!" disabled={disabled} onClick={onRemove}>{text.remove}</Button>}
      </div>
      {live && <DropdownMenu>
        <DropdownMenuTrigger disabled={disabled} aria-label={named(text.options)} data-testid="collab-row-menu" className="col-start-3 row-start-1 grid h-11 w-11 place-items-center rounded-md text-muted-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:col-start-4">
          <MoreVertical aria-hidden="true" className="size-5" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-52 [&_[data-slot=dropdown-menu-item]]:min-h-11!">
          <DropdownMenuItem disabled={index === 0} onSelect={() => onMove(index - 1)}><ArrowUp aria-hidden="true" />{text.moveUp}</DropdownMenuItem>
          <DropdownMenuItem disabled={index === last} onSelect={() => onMove(index + 1)}><ArrowDown aria-hidden="true" />{text.moveDown}</DropdownMenuItem>
          {row.state === 'waiting' && row.link && <DropdownMenuItem onSelect={onCopy}><Link2 aria-hidden="true" />{text.copyLink}</DropdownMenuItem>}
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={onRemove}><X aria-hidden="true" />{row.state === 'waiting' ? text.cancelInvite : text.remove}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>}
      {help && <p className="col-span-2 col-start-2 pb-1 text-xs text-muted-foreground sm:col-start-2 sm:col-end-5">{help}</p>}
    </li>
  );
}

interface CollaboratorsFieldProps {
  /** The video's own channel: it can't be added */
  channelId: string;
  rows: CollaboratorRow[];
  onChange: (rows: CollaboratorRow[]) => void;
  max: number;
  status?: 'loading' | 'ready' | 'failed';
  onRetry?: () => void;
  kids?: boolean;
  /** A recording has no analytics of its own to share */
  sharesAnalytics?: boolean;
  disabled?: boolean;
}

export function CollaboratorsField({ channelId, rows, onChange, max, status = 'ready', onRetry, kids, sharesAnalytics = true, disabled }: CollaboratorsFieldProps) {
  const { t, lang } = useLanguage();
  const text = collaborationTexts(lang);
  const id = useId().replace(/:/g, '');
  const [query, setQuery] = useState('');
  const [notice, setNotice] = useState('');
  const { confirm, dialog } = useConfirm();
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
  const ids = useMemo(() => rows.map((row) => row.channel.id), [rows]);
  const used = rows.filter(holdsPlace).length;
  const full = used >= max;
  const fill = (template: string) => fillTemplate(lang, template, { count: formatNumber(lang, used), max: formatNumber(lang, max) });

  const load = useCallback(async (q: string, signal: AbortSignal): Promise<AutocompleteOption[]> => {
    const found = await fetchSuggestions(q.replace(/^@+/, ''), { types: ['channel'], limit: 10, signal });
    return found.filter((item: SearchSuggestion) => item.id && item.id !== channelId).map((item) => {
      const name = suggestionLabel(item, lang);
      return {
        id: item.id!, label: name, subtitle: item.handle ? `\u2066${formatHandle(item.handle)}\u2069` : item.subtitle, keywords: [item.handle, item.text], thumbnailUrl: item.thumbnailUrl, thumbnailShape: 'round' as const,
        icon: <ComposerAvatar name={name} as="channel" className="h-8 w-8" testId="suggestion-letter" />,
        value: { id: item.id!, name, handle: item.handle, avatarUrl: item.thumbnailUrl } satisfies CollaboratorRow['channel'],
      };
    });
  }, [channelId, lang]);

  const remove = async (row: CollaboratorRow) => {
    // Only a channel viewers already see needs a question; the rest is undone by adding it again
    if (row.state === 'accepted' && !(await confirm({ title: fillTemplate(lang, text.removeTitle, { channel: `\u2068${row.channel.name}\u2069` }), description: text.removeBody, confirmLabel: text.remove, testId: 'collab-remove' }))) return;
    onChange(rows.filter((item) => item !== row));
  };
  const copy = async (link: string) => {
    try {
      await navigator.clipboard.writeText(link);
      setNotice(text.copied);
    } catch {
      setNotice(t.common.error);
    }
  };
  const drop = ({ active, over }: DragEndEvent) => {
    if (over && active.id !== over.id) onChange(openFirst(moveRow(rows, ids.indexOf(String(active.id)), ids.indexOf(String(over.id)))));
  };

  return (
    <section aria-labelledby={`${id}-label`} data-testid="collaborators-field">
      <div className="flex items-baseline justify-between gap-3">
        <label id={`${id}-label`} htmlFor={`${id}-search`} className={labelClass}>{text.field}</label>
        {status === 'ready' && <span className="text-xs text-muted-foreground" data-testid="collab-count">{fill(text.count)}</span>}
      </div>
      <p className={cn(hintClass, 'mb-2')}>{text.fieldHelp}</p>
      {status === 'loading' && <div role="status" aria-label={t.common.loading} className="space-y-3 py-1">{[0, 1].map((i) => <div key={i} className="flex items-center gap-3"><span className="size-10 animate-pulse rounded-full bg-muted motion-reduce:animate-none" /><span className="h-4 w-1/3 animate-pulse rounded bg-muted motion-reduce:animate-none" /></div>)}</div>}
      {status === 'failed' && <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-[var(--fanous-color-error-text)]"><span>{text.loadFailed}</span><Button type="button" variant="outline" className="min-h-11!" onClick={onRetry}>{t.common.retry}</Button></div>}
      {status === 'ready' && (
        <>
          {full ? <p className="rounded-md border border-border px-3 py-3 text-sm text-foreground" data-testid="collab-full">{fill(text.limitReached)}</p> : (
            <div className="relative">
              <Search aria-hidden="true" className="pointer-events-none absolute start-3 top-1/2 z-[1] size-4 -translate-y-1/2 text-muted-foreground" />
              <Autocomplete value={query} onValueChange={setQuery} load={load} loadKey={channelId} minChars={2} inputId={`${id}-search`} listLabel={text.searchList} testId="collab-search"
                noMatchesText={text.nobodyFound} errorText={() => text.searchFailed}
                decorate={(option) => (ids.includes(option.id) ? { disabled: true, selected: true, subtitle: joinMeta(lang, [text.alreadyAdded, option.subtitle], '·') } : {})}
                onSelect={(option) => {
                  setQuery('');
                  onChange(openFirst([...rows, { channel: option.value as CollaboratorRow['channel'], state: 'new', analytics: false }]));
                }}
                inputProps={{ type: 'search', placeholder: text.search, disabled, autoComplete: 'off' }}
                inputClassName="h-11 w-full text-ellipsis rounded-md border border-input bg-transparent ps-9 pe-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" />
            </div>
          )}
          {used > 1 && <p className={cn(hintClass, 'mt-2')}>{text.orderHelp}</p>}
          {rows.length > 0 && (
            <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={drop}>
              <SortableContext items={ids} strategy={verticalListSortingStrategy}>
                <ol className="mt-2 divide-y divide-border">
                  {rows.map((row, index) => (
                    <Row key={row.channel.id} row={row} sharesAnalytics={sharesAnalytics} index={index} last={used - 1} canInvite={!full} disabled={disabled} onMove={(to) => onChange(moveRow(rows, index, to))}
                      onChange={(patch) => onChange(openFirst(rows.map((item) => (item === row ? { ...item, ...patch } : item))))} onRemove={() => void remove(row)} onCopy={() => void copy(row.link!)} />
                  ))}
                </ol>
              </SortableContext>
            </DndContext>
          )}
          {kids && rows.length > 0 && <p className={hintClass}>{text.fieldKids}</p>}
        </>
      )}
      <p role="status" className={notice ? 'mt-2 text-sm text-[var(--fanous-color-success-text)]' : 'sr-only'}>{notice}</p>
      {dialog}
    </section>
  );
}
