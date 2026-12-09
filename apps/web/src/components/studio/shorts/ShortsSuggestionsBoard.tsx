'use client';

/**
 * Studio → Content → Short suggestions (wiki AUN-SHORTS-SUGGEST §9.3–§9.4): the channel's suggested
 * Shorts across its videos, filtered by status and length, sorted by score or newest, a page at a
 * time. Dismiss one or several; Extract opens the extractor on the suggestion. Owners and channel
 * admins also get the channel's automatic setting at the top (only while `shortsSuggestAuto` is on).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { fillTemplate, formatInteger, type ShortSuggestSettingsView, type ShortSuggestionStatus, type ShortSuggestionView } from '@al-ummah/shared-types';
import { Button } from '@/components/ui/button';
import { useLanguage } from '@/hooks/useLanguage';
import { reportError } from '@/lib/errors/reporter';
import {
  bulkDismissShortSuggestions,
  dismissShortSuggestion,
  getShortSuggestSettings,
  listChannelShortSuggestions,
  saveShortSuggestSettings,
  ShortSuggestionsRequestError,
} from '@/lib/studio/short-suggestions-client';
import { cn } from '@/lib/utils';
import { ShortSuggestionCard } from './ShortSuggestionCard';

export const BOARD_PAGE_SIZE = 20;

const STATUSES: readonly ShortSuggestionStatus[] = ['new', 'extracted', 'dismissed'];
export type LengthFilter = 'all' | 'short' | 'medium' | 'long';
const LENGTHS: readonly LengthFilter[] = ['all', 'short', 'medium', 'long'];
/** Under 1 minute, 1–2 minutes, 2–3 minutes (a Short is at most 3) */
export const LENGTH_RANGES: Record<LengthFilter, { minSec?: number; maxSec?: number }> = {
  all: {},
  short: { maxSec: 60 },
  medium: { minSec: 60, maxSec: 120 },
  long: { minSec: 120, maxSec: 180 },
};
const SORTS = ['score', 'recent'] as const;
type Sort = (typeof SORTS)[number];

interface Props {
  locale: string;
  channelId: string;
  canExtractShort: boolean;
  /** shortsSuggestAuto is on and the role may change the channel (channel.edit) */
  canManageAuto: boolean;
}

function Chips<T extends string>({ label, value, options, labels, onChange, testId }: { label: string; value: T; options: readonly T[]; labels: Record<T, string>; onChange: (value: T) => void; testId: string }) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap items-center gap-1.5" data-testid={testId}>
      <span className="me-1 text-sm text-muted-foreground">{label}</span>
      {options.map((option) => (
        <button
          key={option}
          type="button"
          aria-pressed={value === option}
          onClick={() => onChange(option)}
          data-testid={`${testId}-${option}`}
          className={cn(
            'min-h-11 rounded-full border px-3 text-sm',
            value === option ? 'border-primary bg-primary text-primary-foreground' : 'border-border bg-background text-foreground hover:bg-muted',
          )}
        >
          {labels[option]}
        </button>
      ))}
    </div>
  );
}

function Toggle({ id, label, checked, disabled, onChange }: { id: string; label: string; checked: boolean; disabled?: boolean; onChange: (checked: boolean) => void }) {
  return (
    <label htmlFor={id} className="flex min-h-11 cursor-pointer items-center gap-3 text-sm text-foreground">
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        data-testid={id}
        className={cn('relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border border-border transition-colors aun-disabled-primary', checked ? 'bg-primary' : 'bg-muted')}
      >
        <span aria-hidden="true" className={cn('inline-block h-5 w-5 rounded-full bg-background shadow-sm transition-transform', checked ? 'translate-x-5 rtl:-translate-x-5' : 'translate-x-0')} />
      </button>
      <span>{label}</span>
    </label>
  );
}

export function ShortsSuggestionsBoard({ locale, channelId, canExtractShort, canManageAuto }: Props) {
  const { t, lang } = useLanguage();
  const text = t.studio.shortSuggest;
  const board = text.board;
  const [status, setStatus] = useState<ShortSuggestionStatus>('new');
  const [length, setLength] = useState<LengthFilter>('all');
  const [sort, setSort] = useState<Sort>('score');
  const [items, setItems] = useState<ShortSuggestionView[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [settings, setSettings] = useState<ShortSuggestSettingsView | null>(null);
  const [settingsNote, setSettingsNote] = useState<{ ok: boolean; text: string } | null>(null);
  const request = useRef(0);

  const report = useCallback((err: unknown) => {
    reportError(err, { shown: true, status: err instanceof ShortSuggestionsRequestError ? err.status : undefined, extra: { area: 'studio-short-suggestions-board', channelId } });
  }, [channelId]);

  const query = useCallback((after: string | null) => ({ status, sort, limit: BOARD_PAGE_SIZE, cursor: after, ...LENGTH_RANGES[length] }), [status, sort, length]);

  // A filter change reads the first page again (a slower earlier answer never replaces it)
  useEffect(() => {
    const controller = new AbortController();
    const mine = ++request.current;
    setLoading(true);
    setError(null);
    setSelected(new Set());
    listChannelShortSuggestions(channelId, query(null), controller.signal)
      .then((page) => {
        if (mine !== request.current) return;
        setItems(page.items);
        setCursor(page.nextCursor);
      })
      .catch((err) => {
        if (controller.signal.aborted || mine !== request.current) return;
        report(err);
        setItems([]);
        setCursor(null);
        setError(text.loadFailed);
      })
      .finally(() => {
        if (mine === request.current) setLoading(false);
      });
    return () => controller.abort();
  }, [channelId, query, report, text.loadFailed]);

  useEffect(() => {
    if (!canManageAuto) return;
    const controller = new AbortController();
    getShortSuggestSettings(channelId, controller.signal)
      .then(setSettings)
      .catch((err) => {
        if (!controller.signal.aborted) report(err);
      });
    return () => controller.abort();
  }, [canManageAuto, channelId, report]);

  const loadMore = async () => {
    if (!cursor) return;
    const mine = request.current;
    setLoadingMore(true);
    try {
      const page = await listChannelShortSuggestions(channelId, query(cursor));
      if (mine !== request.current) return;
      setItems((current) => [...current, ...page.items.filter((item) => !current.some((c) => c.id === item.id))]);
      setCursor(page.nextCursor);
    } catch (err) {
      report(err);
      setError(text.loadFailed);
    } finally {
      setLoadingMore(false);
    }
  };

  const remove = (ids: ReadonlySet<string>) => {
    setItems((current) => current.filter((item) => !ids.has(item.id)));
    setSelected((current) => new Set([...current].filter((id) => !ids.has(id))));
  };

  const dismissOne = async (suggestion: ShortSuggestionView) => {
    setBusy(true);
    setError(null);
    try {
      await dismissShortSuggestion(channelId, suggestion.id);
      remove(new Set([suggestion.id]));
    } catch (err) {
      report(err);
      setError(text.actionFailed);
    } finally {
      setBusy(false);
    }
  };

  const dismissSelected = async () => {
    if (selected.size === 0) return;
    const ids = new Set(selected);
    setBusy(true);
    setError(null);
    try {
      await bulkDismissShortSuggestions(channelId, [...ids]);
      remove(ids);
    } catch (err) {
      report(err);
      setError(text.actionFailed);
    } finally {
      setBusy(false);
    }
  };

  const select = (suggestion: ShortSuggestionView, on: boolean) => {
    setSelected((current) => {
      const next = new Set(current);
      if (on) next.add(suggestion.id);
      else next.delete(suggestion.id);
      return next;
    });
  };

  const save = async (next: { auto: boolean; includePrivate: boolean }) => {
    if (!settings) return;
    const before = settings;
    setSettings({ ...settings, ...next });
    setSettingsNote(null);
    try {
      setSettings(await saveShortSuggestSettings(channelId, next));
      setSettingsNote({ ok: true, text: text.auto.saved });
    } catch (err) {
      report(err);
      setSettings(before);
      setSettingsNote({ ok: false, text: text.auto.saveFailed });
    }
  };

  const filtered = length !== 'all' || status !== 'new';
  const emptyText = filtered ? board.emptyFiltered : settings?.auto ? board.emptyAutoOn : board.emptyAutoOff;

  return (
    <section aria-labelledby="short-suggestions-heading" className="space-y-4" data-testid="short-suggestions-board">
      <header className="space-y-1">
        <h1 id="short-suggestions-heading" className="text-xl font-semibold text-foreground">{board.heading}</h1>
        <p className="text-sm text-muted-foreground">{board.intro}</p>
      </header>

      {canManageAuto && settings && (
        <section aria-labelledby="short-suggestions-auto" data-testid="short-suggestions-auto" className="space-y-2 rounded-lg border border-border bg-card p-4 text-card-foreground">
          <h2 id="short-suggestions-auto" className="text-sm font-semibold text-foreground">{text.auto.heading}</h2>
          <div className="flex flex-wrap gap-x-6">
            <Toggle id="short-suggestions-auto-toggle" label={text.auto.toggle} checked={settings.auto} onChange={(auto) => save({ auto, includePrivate: settings.includePrivate })} />
            <Toggle id="short-suggestions-auto-private" label={text.auto.includePrivate} checked={settings.includePrivate} onChange={(includePrivate) => save({ auto: settings.auto, includePrivate })} />
          </div>
          <p className="text-xs text-muted-foreground">{text.auto.hint}</p>
          <p className="text-xs text-muted-foreground" data-testid="short-suggestions-auto-usage">
            {settings.limitMinutes === null
              ? fillTemplate(lang, text.auto.usageUnlimited, { used: formatInteger(lang, settings.usedMinutes) })
              : fillTemplate(lang, text.auto.usage, { used: formatInteger(lang, settings.usedMinutes), limit: formatInteger(lang, settings.limitMinutes) })}
          </p>
          {settingsNote && (
            <p role={settingsNote.ok ? 'status' : 'alert'} className={cn('text-xs', settingsNote.ok ? 'text-muted-foreground' : 'text-[var(--fanous-color-error-text)]')} data-testid="short-suggestions-auto-note">
              {settingsNote.text}
            </p>
          )}
        </section>
      )}

      <div role="group" aria-label={board.filters} className="flex flex-col gap-2 md:flex-row md:flex-wrap md:gap-x-6">
        <Chips label={board.status} value={status} options={STATUSES} labels={board.statuses} onChange={setStatus} testId="short-suggestions-status" />
        <Chips label={board.length} value={length} options={LENGTHS} labels={board.lengths} onChange={setLength} testId="short-suggestions-length" />
        <Chips label={board.sort} value={sort} options={SORTS} labels={board.sorts} onChange={setSort} testId="short-suggestions-sort" />
      </div>

      {selected.size > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted p-2" data-testid="short-suggestions-selection">
          <Button type="button" variant="outline" className="min-h-11!" disabled={busy} onClick={dismissSelected} data-testid="short-suggestions-dismiss-selected">
            {fillTemplate(lang, board.dismissSelected, { count: formatInteger(lang, selected.size) })}
          </Button>
          <Button type="button" variant="ghost" className="min-h-11!" onClick={() => setSelected(new Set())}>
            {board.clearSelection}
          </Button>
        </div>
      )}

      {error && <p role="alert" className="text-sm text-[var(--fanous-color-error-text)]" data-testid="short-suggestions-board-error">{error}</p>}
      {loading && <p role="status" className="text-sm text-muted-foreground">{text.loading}</p>}
      {!loading && !error && items.length === 0 && <p role="status" className="text-sm text-muted-foreground" data-testid="short-suggestions-board-empty">{emptyText}</p>}

      {items.length > 0 && (
        <ul className="grid grid-cols-1 gap-3 lg:grid-cols-2" data-testid="short-suggestions-grid">
          {items.map((suggestion) => (
            <li key={suggestion.id}>
              <ShortSuggestionCard
                locale={locale}
                channelId={channelId}
                suggestion={suggestion}
                canExtractShort={canExtractShort}
                onDismiss={dismissOne}
                busy={busy}
                selected={selected.has(suggestion.id)}
                onSelect={suggestion.status === 'new' ? select : undefined}
                showOpenVideo
              />
            </li>
          ))}
        </ul>
      )}

      {cursor && !loading && (
        <Button type="button" variant="outline" className="min-h-11!" disabled={loadingMore} onClick={loadMore} data-testid="short-suggestions-load-more">
          {board.loadMore}
        </Button>
      )}
    </section>
  );
}
