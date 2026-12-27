'use client';

/**
 * The one autocomplete for every search and lookup box in the admin.
 *
 * - search mode: a free-text box (name="q"). Suggestions appear as the admin
 *   types; Enter still runs the full-text filter, choosing a suggestion opens it.
 * - pick mode: a field whose value is an id. The admin types a name, @handle,
 *   email or title (or pastes an id) and chooses; the id travels in a hidden
 *   input named `name`, so a GET filter form keeps the id in the URL. A chosen
 *   value shows as a chip with its picture and name.
 *
 * Initial results (pick mode by default; owner rule 2026-11-11): the box opens
 * with the newest items of its kind before anything is typed, pages on as the
 * list is scrolled (or arrowed) to its end, and shows a skeleton while loading,
 * a note when there is nothing and a retry when it fails. The current value is
 * marked when the admin changes it.
 *
 * Own search source (the channel transfer, issue #713): `source` replaces the
 * suggest API for the opening list and for typed queries; its items may carry a
 * line of facts (`meta`) and be listed but not choosable (`disabled`: banned
 * users). With `chosen="card"` the chosen item shows as a card with its facts
 * and one button to choose again, which takes the focus.
 *
 * Accessibility: WAI-ARIA 1.2 combobox with a listbox popup (see
 * autocomplete-model.ts for the keys). The result count is announced in a
 * polite live region. Layout uses logical properties, so it is correct in RTL;
 * ids are always shown left-to-right.
 */
import { useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import { ControlTip, Tip } from '@/components/help/Tip';
import { flushSync } from 'react-dom';
import { fitToViewport } from '../../../../../packages/fanous-tokens/nav/menu-fit.js';
import type { AdminSuggestion } from '@al-ummah/shared-types';
import { useLanguage } from '@/i18n/I18nProvider';
import type { MessageKey } from '@/i18n/translate';
import { fieldClass } from '@/components/ui';
import { logger } from '@/lib/logger-client';
import {
  DEBOUNCE_MS,
  MIN_QUERY,
  addPage,
  closed,
  failed,
  hrefFor,
  initialState,
  initialUrl,
  showInitial,
  keyDown,
  phaseOf,
  selectable,
  avatarInitial,
  isArabicInitial,
  ARABIC_INITIAL_STYLE,
  received,
  reopened,
  resolveUrl,
  suggestUrl,
  typed,
  type AutocompleteItem,
  type AutocompleteKind,
  type AutocompleteMode,
  type AutocompleteOption,
  type AutocompleteState,
  type InitialList,
  type SourceItem,
} from './autocomplete-model';

export interface AutocompleteHandle {
  focusForValidation(): void;
}

export interface AutocompleteProps {
  ref?: React.Ref<AutocompleteHandle>;
  kind: AutocompleteKind;
  mode: AutocompleteMode;
  label: string;
  /** search: the query parameter (usually q). pick: the hidden input carrying the id. Omit for an action field. */
  name?: string;
  /** search: the text. pick: the id. */
  defaultValue?: string;
  /** pick: the chosen item when the page already has it (saves a lookup) */
  defaultItem?: AdminSuggestion | null;
  /** pick: called with the chosen id ('' when cleared) and its suggestion */
  onChange?: (id: string, item: AdminSuggestion | null) => void;
  /** Track an uncommitted replacement. Changing a pick clears the prior selection; choosing or clearing ends the draft. */
  onTextChange?: (text: string) => void;
  /** pick: submit the surrounding form when a value is chosen or cleared (GET filter forms) */
  submitOnChange?: boolean;
  placeholder?: string;
  hint?: string;
  errorId?: string;
  fieldId?: string;
  testId?: string;
  className?: string;
  disabled?: boolean;
  /** Open with the newest items before anything is typed (default: pick mode yes, search mode no: the list below already shows them) */
  initialResults?: boolean;
  /** Show each item's id beside it (default false; the id stays in the option's tooltip). Turn on only where the admin needs to read or copy the id (e.g. channel transfer confirm). */
  showIds?: boolean;
  /**
   * The box's own search instead of the suggest API: called with '' for the opening list
   * (then with the next cursor) and with the typed text. Keep it stable (useCallback).
   */
  source?: AutocompleteSource;
  /** pick: offer "Use this ID" for a pasted id (default yes; off where only listed items may be chosen) */
  allowIds?: boolean;
  /** pick: how the chosen item shows: a chip with Change and Remove (default), or a card with its facts and one Change button */
  chosen?: 'chip' | 'card';
  /** The card's Change button (default "Change") */
  changeLabel?: string;
  /** Words for this box's list, where the general ones would not fit ("No videos user matches …") */
  messages?: AutocompleteMessages;
  /** Show the status line under the box (it is always read to screen readers) */
  showStatus?: boolean;
  /** inline: the list opens in the page flow, pushing what follows down, instead of over it (a picker inside a card) */
  popup?: 'overlay' | 'inline';
}

export type AutocompleteSource = (query: string, cursor: string | null, signal: AbortSignal) => Promise<{ items: SourceItem[]; next?: string | null }>;

export interface AutocompleteMessages {
  /** The opening list has items */
  recent?: (count: number) => string;
  /** The opening list is empty */
  emptyList?: string;
  /** A typed query found nothing */
  noMatches?: (query: string) => string;
  /** A typed query found some */
  count?: (count: number) => string;
}

const KIND_LABEL: Record<AutocompleteKind, MessageKey> = {
  channel: 'autocomplete.kinds.channel',
  user: 'autocomplete.kinds.user',
  video: 'autocomplete.kinds.video',
  playlist: 'autocomplete.kinds.playlist',
  post: 'autocomplete.kinds.post',
  comment: 'autocomplete.kinds.comment',
  contact: 'autocomplete.kinds.contact',
  error: 'autocomplete.kinds.error',
  invite: 'autocomplete.kinds.invite',
  report: 'autocomplete.kinds.report',
  feature: 'autocomplete.kinds.feature',
  help: 'autocomplete.kinds.help',
};

/** An own source's answer. Only a feature box lists features, and its items go nowhere else: the rest of the box keeps the suggest API's kinds. */
const ask = (source: AutocompleteSource, query: string, cursor: string | null, signal: AbortSignal) => source(query, cursor, signal) as Promise<{ items: AutocompleteItem[]; next?: string | null }>;

type Envelope<T> = { success?: boolean; result?: T };

async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, { signal, headers: { Accept: 'application/json' }, cache: 'no-store' });
  const body = (await res.json().catch(() => ({}))) as Envelope<T>;
  if (!res.ok || body.success === false || !body.result) throw new Error(`Suggestions answered ${res.status}`);
  return body.result;
}

export function Autocomplete({
  ref,
  kind,
  mode,
  label,
  name,
  defaultValue = '',
  defaultItem,
  onChange,
  onTextChange,
  submitOnChange = false,
  placeholder,
  hint,
  errorId,
  fieldId,
  testId,
  className = '',
  disabled = false,
  initialResults,
  showIds = false,
  source,
  allowIds = true,
  chosen = 'chip',
  changeLabel,
  messages,
  showStatus = false,
  popup = 'overlay',
}: AutocompleteProps) {
  const initialOn = initialResults ?? mode === 'pick';
  const rules = { allowIds };
  const changeRef = useRef<HTMLButtonElement>(null);
  const { t } = useLanguage();
  const ids = useId();
  const inputId = fieldId ?? `${ids}-input`;
  const listId = `${ids}-list`;
  const hintId = `${ids}-hint`;
  const optionId = (i: number) => `${ids}-opt-${i}`;

  const inputRef = useRef<HTMLInputElement>(null);
  const hiddenRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const [state, setState] = useState<AutocompleteState>(() => initialState(mode === 'search' ? defaultValue : ''));
  useImperativeHandle(ref, () => ({
    focusForValidation() {
      inputRef.current?.focus();
      // Focus prepares the initial results. Keep them available for the next user interaction.
      setState(closed);
    },
  }), []);
  // pick mode: the chosen id and what it is (null while it is being looked up or when nothing has that id)
  const [picked, setPicked] = useState<{ id: string; item: AutocompleteItem | null; missing: boolean } | null>(() =>
    mode === 'pick' && defaultValue ? { id: defaultValue, item: defaultItem?.id === defaultValue ? defaultItem : null, missing: false } : null,
  );
  const [editing, setEditing] = useState(false);
  // Initial results: loaded on first open, kept for the life of the box
  const [initial, setInitial] = useState<InitialList | null>(null);
  const initialRef = useRef<InitialList | null>(null);
  const initialAbort = useRef<AbortController | null>(null);

  const loadInitial = useCallback(
    (cursor: string | null) => {
      initialAbort.current?.abort();
      const controller = new AbortController();
      initialAbort.current = controller;
      const loading: InitialList = cursor && initialRef.current ? { ...initialRef.current, status: 'more' } : { items: [], next: null, status: 'loading' };
      initialRef.current = loading;
      setInitial(loading);
      if (!cursor) setState((s) => showInitial(s, loading));
      (source ? ask(source, '', cursor, controller.signal) : getJson<{ items: AdminSuggestion[]; next?: string | null }>(initialUrl(kind, cursor), controller.signal))
        .then(({ items, next }) => {
          const list = addPage(initialRef.current, { items, next: next ?? null }, !!cursor);
          initialRef.current = list;
          setInitial(list);
          setState((s) => showInitial(s, list));
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          logger.warn('[Autocomplete] Initial results failed', { kind, error: error instanceof Error ? error.message : String(error) });
          const list: InitialList = { ...(initialRef.current ?? { items: [], next: null }), status: 'error' };
          initialRef.current = list;
          setInitial(list);
          setState((s) => showInitial(s, list));
        });
    },
    [kind, source],
  );
  useEffect(() => () => initialAbort.current?.abort(), []);

  /** `reload`: a list whose first page failed is asked for again. */
  const openInitial = useCallback((reload = true) => {
    if (!initialOn) return;
    setState((s) => reopened(s, initialRef.current));
    if (!initialRef.current || (initialRef.current.status === 'error' && initialRef.current.items.length === 0 && reload)) loadInitial(null);
  }, [initialOn, loadInitial]);

  const loadMore = useCallback(() => {
    const list = initialRef.current;
    if (list && list.status === 'ready' && list.next && state.query.trim().length === 0) loadInitial(list.next);
  }, [loadInitial, state.query]);

  // Look up the name of an id that came from the URL, for the chip
  useEffect(() => {
    if (!picked || picked.item || picked.missing) return;
    // An own source has no lookup by id: the page passes the chosen item
    if (source) {
      setPicked((p) => (p && p.id === picked.id ? { ...p, missing: true } : p));
      return;
    }
    const controller = new AbortController();
    getJson<{ item: AdminSuggestion | null }>(resolveUrl(kind, picked.id), controller.signal)
      .then(({ item }) => setPicked((p) => (p && p.id === picked.id ? { ...p, item, missing: !item } : p)))
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        logger.warn('[Autocomplete] Could not look up the chosen item', { kind, error: error instanceof Error ? error.message : String(error) });
        setPicked((p) => (p && p.id === picked.id ? { ...p, missing: true } : p));
      });
    return () => controller.abort();
  }, [kind, picked, source]);

  // Ask for suggestions after the admin stops typing; a newer query aborts the older request
  const query = state.query;
  useEffect(() => {
    const q = query.trim();
    if (q.length < MIN_QUERY) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      (source ? ask(source, q, null, controller.signal) : getJson<{ items: AdminSuggestion[] }>(suggestUrl(kind, q), controller.signal))
        .then(({ items }) => setState((s) => received(s, mode, q, items, { allowIds })))
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          logger.warn('[Autocomplete] Suggestions failed', { kind, error: error instanceof Error ? error.message : String(error) });
          setState((s) => failed(s, mode, q, { allowIds }));
        });
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [kind, mode, query, source, allowIds]);

  // Arrowing onto the last option of the initial list asks for the next page
  useEffect(() => {
    if (initialOn && state.active >= 0 && state.active >= state.options.length - 1) loadMore();
  }, [initialOn, state.active, state.options.length, loadMore]);

  // Keep the active option in view while arrowing through a long list
  useEffect(() => {
    if (state.active < 0) return;
    document.getElementById(optionId(state.active))?.scrollIntoView?.({ block: 'nearest' });
    // optionId is derived from a stable useId value
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.active]);

  const submitForm = useCallback(() => {
    const form = (hiddenRef.current ?? inputRef.current)?.form;
    form?.requestSubmit();
  }, []);

  const setValue = useCallback(
    (id: string, item: AdminSuggestion | null) => {
      // flushSync so the hidden input holds the new id before the form is submitted
      flushSync(() => {
        setPicked(id ? { id, item, missing: false } : null);
        setEditing(false);
        setState(initialState());
      });
      if (initialRef.current) setState((s) => showInitial(s, initialRef.current));
      onTextChange?.('');
      onChange?.(id, item);
      if (submitOnChange) submitForm();
      // The box is replaced by the card: its button takes the focus, so the keyboard stays in place
      if (id && chosen === 'card') changeRef.current?.focus();
    },
    [onChange, onTextChange, submitOnChange, submitForm, chosen],
  );

  const choose = useCallback(
    (option: AutocompleteOption) => {
      if (!selectable(option)) return;
      if (option.type === 'searchAll') {
        flushSync(() => setState((s) => closed({ ...s, query: option.query })));
        submitForm();
        return;
      }
      if (mode === 'search') {
        // A plain navigation: the admin pages render on the server, and this keeps the box usable outside the app router
        if (option.type === 'suggestion') window.location.assign(hrefFor(option.suggestion));
        setState(closed);
        return;
      }
      if (option.type === 'suggestion') setValue(option.suggestion.id, option.suggestion);
      else setValue(option.id, null);
    },
    [mode, setValue, submitForm],
  );

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    // Escape on an empty box while changing a chosen value puts the chip back
    if (e.key === 'Escape' && mode === 'pick' && picked && !state.open && !state.query) {
      e.preventDefault();
      setEditing(false);
      return;
    }
    // Forward from a failure goes to Retry; leaving that closes the list (onBlur)
    if (e.key === 'Tab' && !e.shiftKey && expanded && initialFailed) return;
    if (e.key === 'ArrowDown' && initialOn && !state.open && !state.options.length && state.query.trim().length < MIN_QUERY) {
      e.preventDefault();
      openInitial();
      return;
    }
    const result = keyDown(state, mode, e.key, e.altKey, rules);
    if (result.preventDefault) e.preventDefault();
    setState(result.state);
    if (result.effect.type === 'clear') onTextChange?.('');
    if (result.effect.type === 'choose') choose(result.effect.option);
  };

  function editSelection() {
    flushSync(() => {
      if (onTextChange) {
        setPicked(null);
        onChange?.('', null);
      }
      setEditing(true);
    });
    inputRef.current?.focus();
  }

  const showChip = mode === 'pick' && picked && !editing;
  const expanded = state.open && !showChip && (state.options.length > 0 || state.status !== 'idle');
  // Never past the screen's edge (docs/design/NAV.md): the popup is min-w-72 from the box's start
  const popupRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (expanded) fitToViewport(popupRef.current);
  }, [expanded]);
  const activeId = expanded && state.active >= 0 ? optionId(state.active) : undefined;

  const suggestionCount = state.options.filter((o) => o.type === 'suggestion').length;
  // The box shows the initial list (nothing, or one character, typed)
  const showingInitial = initialOn && state.query.trim().length < MIN_QUERY;
  // A later page failed too: its items stay, with Retry
  const initialFailed = showingInitial && initial?.status === 'error';
  const emptyInitial = showingInitial && !state.query.trim() && state.status === 'ready' && suggestionCount === 0;
  // Something typed (one character filters the opening list) and nothing to choose: the list says so, or the status
  // line under the box does (no empty list then)
  const none = !!state.query.trim() && state.status === 'ready' && state.options.length === 0;
  // In a picker Enter has nothing to search
  const noMatches = messages?.noMatches?.(state.query.trim()) ?? t(mode === 'pick' ? 'autocomplete.pickNoMatches' : 'autocomplete.noMatches');
  const announcement = !expanded
    ? ''
    : state.status === 'loading' && state.options.length === 0
      ? t(showingInitial ? 'autocomplete.loadingList' : 'autocomplete.searching')
      : state.status === 'error' || initialFailed
        ? t(showingInitial ? 'autocomplete.listFailed' : 'autocomplete.failed')
        : emptyInitial
          ? (messages?.emptyList ?? t('autocomplete.emptyList'))
          : suggestionCount === 0
            ? noMatches
            : showingInitial && !state.query.trim()
              ? (messages?.recent?.(suggestionCount) ?? t('autocomplete.recent', { count: suggestionCount }))
              : (messages?.count?.(suggestionCount) ?? t('autocomplete.count', { count: suggestionCount }));
  const phase = phaseOf(state);

  return (
    <div className={`flex flex-col gap-1 ${className}`} data-testid={testId} data-mode={mode} data-kind={kind}>
      <label htmlFor={inputId} className="text-sm text-fg-muted">
        {label}
      </label>
      {mode === 'pick' && name !== undefined && <input ref={hiddenRef} type="hidden" name={name} value={picked?.id ?? ''} />}

      {showChip && chosen === 'card' ? (
        <PickedCard picked={picked} kind={kind} showIds={showIds} label={changeLabel ?? t('autocomplete.change')} buttonRef={changeRef} disabled={disabled} onChange={editSelection} testId={testId} />
      ) : showChip ? (
        <PickedChip
          picked={picked}
          kindLabel={t(KIND_LABEL[kind])}
          inputId={inputId}
          disabled={disabled}
          onChange={editSelection}
          onClear={() => setValue('', null)}
          testId={testId}
          showIds={showIds}
        />
      ) : (
        <div
          className="relative"
          onBlur={(e) => {
            // Focus went into the list (Retry): it stays
            if (e.currentTarget.contains(e.relatedTarget)) return;
            setState(closed);
            // Leaving the box while changing a chosen value, with nothing typed, keeps the old value
            if (mode === 'pick' && picked && !state.query.trim()) setEditing(false);
          }}
        >
          <input
            ref={inputRef}
            id={inputId}
            type={mode === 'search' ? 'search' : 'text'}
            name={mode === 'search' ? name : undefined}
            role="combobox"
            aria-expanded={expanded}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={activeId}
            aria-invalid={errorId ? true : undefined}
            aria-describedby={[hint && hintId, errorId].filter(Boolean).join(' ') || undefined}
            autoComplete="off"
            spellCheck={false}
            // Empty, the box follows the page (an Arabic placeholder starts at the right); typed text sets its own
            dir={state.query ? 'auto' : undefined}
            maxLength={200}
            disabled={disabled}
            value={state.query}
            placeholder={placeholder ?? t(mode === 'search' ? 'autocomplete.searchPlaceholder' : 'autocomplete.pickPlaceholder')}
            onChange={(e) => {
              const text = e.target.value;
              onTextChange?.(text);
              setState((s) => (initialOn ? typed(s, text, initialRef.current) : typed(s, text)));
            }}
            onKeyDown={onKeyDown}
            // Back from Retry (Shift+Tab) is not asking for it
            onFocus={(e) => (initialOn ? openInitial(!popupRef.current?.contains(e.relatedTarget)) : setState((s) => (s.options.length > 0 && s.query.trim().length >= MIN_QUERY ? { ...s, open: true } : s)))}
            onClick={() => {
              if (initialOn && !state.open) openInitial();
            }}
            className={`${fieldClass} w-full text-ellipsis`}
            data-testid={testId ? `${testId}-input` : undefined}
          />
          <div data-help-exempt="the suggestions popup, not a card"
            ref={popupRef}
            hidden={!expanded || (none && showStatus)}
            // Scrolling, it would be a tab stop before Retry
            tabIndex={-1}
            className={`aun-glass-panel ${popup === 'inline' ? 'relative' : 'absolute start-0 top-full z-30 min-w-72'} mt-1 w-full overflow-y-auto !rounded-[var(--aun-radius-menu)]`}
            data-testid={testId ? `${testId}-popup` : undefined}
            // A press on the list (its scrollbar too) must not blur the input and close it
            onMouseDown={(e) => e.preventDefault()}
          >
          <ul
            ref={listRef}
            id={listId}
            role="listbox"
            // A scrolling list would be a tab stop of its own; the arrow keys move in it
            tabIndex={-1}
            aria-label={label}
            aria-busy={(showingInitial && (state.status === 'loading' || initial?.status === 'more')) || undefined}
            hidden={!expanded}
            className="max-h-80 overflow-auto py-1"
            data-testid={testId ? `${testId}-list` : undefined}
            onScroll={(e) => {
              const el = e.currentTarget;
              if (showingInitial && el.scrollTop + el.clientHeight >= el.scrollHeight - 48) loadMore();
            }}
          >
            {state.options.map((option, i) => (
              <li
                key={option.type === 'suggestion' ? `${option.suggestion.kind}:${option.suggestion.id}` : option.type}
                id={optionId(i)}
                role="option"
                aria-selected={i === state.active}
                aria-disabled={!selectable(option) || undefined}
                // mousedown would blur the input first and close the list
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  if (!selectable(option)) return;
                  setState(closed);
                  choose(option);
                }}
                onMouseMove={() => i !== state.active && selectable(option) && setState((s) => ({ ...s, active: i }))}
                className={`flex items-center gap-3 px-3 py-2 text-sm ${selectable(option) ? 'cursor-pointer' : 'cursor-not-allowed opacity-60'} ${i === state.active ? 'bg-surface-2 outline outline-2 -outline-offset-2 outline-focus' : ''}`}
                data-testid={testId ? `${testId}-option` : undefined}
                data-option={option.type}
                data-id={option.type === 'suggestion' ? option.suggestion.id : undefined}
                data-user-id={option.type === 'suggestion' && option.suggestion.kind === 'user' ? option.suggestion.id : undefined}
              >
                <OptionContent option={option} kind={kind} current={picked?.id} showIds={showIds} />
              </li>
            ))}
            {state.status === 'loading' && state.options.length === 0 &&
              (showingInitial ? (
                [0, 1, 2, 3].map((i) => (
                  <li key={`sk-${i}`} role="presentation" aria-hidden="true" className="flex items-center gap-3 px-3 py-2" data-testid={testId ? `${testId}-skeleton` : undefined}>
                    <span className="h-9 w-9 shrink-0 animate-pulse rounded bg-surface-2 motion-reduce:animate-none" />
                    <span className="flex flex-1 flex-col gap-1.5">
                      <span className="h-3 w-3/4 animate-pulse rounded bg-surface-2 motion-reduce:animate-none" />
                      <span className="h-2.5 w-1/3 animate-pulse rounded bg-surface-2 motion-reduce:animate-none" />
                    </span>
                  </li>
                ))
              ) : (
                <li role="presentation" className="px-3 py-2 text-sm text-fg-muted">{t('autocomplete.searching')}</li>
              ))}
          </ul>
          {emptyInitial && (
            <p className="px-3 py-2 text-sm text-fg-muted" data-testid={testId ? `${testId}-empty` : undefined}>
              {messages?.emptyList ?? t('autocomplete.emptyList')}
            </p>
          )}
          {none && !showStatus && (
            <p className="px-3 py-2 text-sm text-fg-muted" data-testid={testId ? `${testId}-none` : undefined}>
              {noMatches}
            </p>
          )}
          {showingInitial && initial?.status === 'more' && (
            <p className="px-3 py-2 text-xs text-fg-muted" data-testid={testId ? `${testId}-loading-more` : undefined}>
              {t('autocomplete.loadingMore')}
            </p>
          )}
          {initialFailed && (
            <div className="flex items-center justify-between gap-2 border-t border-border px-3 py-2 text-sm text-fg-muted" data-testid={testId ? `${testId}-error` : undefined}>
              <span>{t('autocomplete.listFailed')}</span>
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  loadInitial(initial.items.length ? initial.next : null);
                  inputRef.current?.focus();
                }}
                className="rounded border border-border px-2 py-1 text-xs text-fg hover:bg-surface-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                data-testid={testId ? `${testId}-retry` : undefined}
              >
                {t('autocomplete.retry')}
              </button>
            </div>
          )}
          </div>
        </div>
      )}
      {hint && (
        <p id={hintId} className="text-xs text-fg-muted">
          {hint}
        </p>
      )}
      <p
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className={showStatus ? 'min-h-4 text-xs text-fg-muted' : 'sr-only'}
        data-testid={testId ? `${testId}-status` : undefined}
        data-status={phase}
      >
        {announcement}
      </p>
      {chosen === 'card' && picked?.item && !editing && (
        <span className="sr-only" aria-live="polite">
          {t('autocomplete.selected', { name: picked.item.label })}
        </span>
      )}
    </div>
  );
}

function Thumb({ suggestion }: { suggestion: Pick<AdminSuggestion, 'kind' | 'imageUrl' | 'label'> }) {
  const round = suggestion.kind === 'channel' || suggestion.kind === 'user';
  const size = suggestion.kind === 'video' ? 'h-9 w-16' : 'h-9 w-9';
  if (suggestion.imageUrl) {
    return <img src={suggestion.imageUrl} alt="" loading="lazy" className={`${size} shrink-0 bg-surface-2 object-cover ${round ? 'rounded-full' : 'rounded'}`} />;
  }
  const initial = avatarInitial(suggestion.label);
  const arabic = isArabicInitial(initial);
  return (
    <span
      aria-hidden="true"
      style={arabic ? ARABIC_INITIAL_STYLE : undefined}
      className={`${size} flex shrink-0 items-center justify-center bg-surface-2 font-medium text-fg-muted ${arabic ? 'text-xl leading-none' : ''} ${round ? 'rounded-full' : 'rounded'}`}
    >
      {initial}
    </span>
  );
}

function OptionContent({ option, kind, current, showIds = false }: { option: AutocompleteOption; kind: AutocompleteKind; current?: string; showIds?: boolean }) {
  const { t } = useLanguage();
  if (option.type === 'searchAll') {
    return (
      <span className="text-fg">
        {t('autocomplete.searchAll')}{' '}
        <bdi className="font-medium">“{option.query}”</bdi>
      </span>
    );
  }
  if (option.type === 'useId') {
    return (
      <span className="text-fg">
        {t('autocomplete.useId', { kind: t(KIND_LABEL[kind]) })}{' '}
        <bdi dir="ltr" className="font-mono text-xs">
          {option.id}
        </bdi>
      </span>
    );
  }
  const s = option.suggestion;
  return (
    <>
      {/* A feature or a setting in the admin guide has no picture */}
      {kind !== 'feature' && s.kind !== 'help' && <Thumb suggestion={s} />}
      <span className="flex min-w-0 flex-col">
        <span className="flex min-w-0 items-center gap-2">
          <ControlTip label={s.id}>
            {(tip) => <span {...tip} className="own-dir truncate text-fg" dir="auto">{s.label}</span>}
          </ControlTip>
          <InvitedBadge suggestion={s} />
          {current === s.id && (
            <span data-help-exempt="inside a suggestion (an option), which takes no other control" className="shrink-0 rounded-full border border-border bg-surface-2 px-2 text-xs text-fg-muted" data-testid="autocomplete-current">
              {t('autocomplete.current')}
            </span>
          )}
        </span>
        <span className="flex min-w-0 flex-wrap gap-x-2 text-xs text-fg-muted">
          {s.secondary && (
            <span className={showIds ? 'own-dir min-w-0 max-w-full truncate' : 'own-dir [overflow-wrap:anywhere]'} dir="auto">
              {s.secondary}
            </span>
          )}
          {showIds && (
            <bdi dir="ltr" className="min-w-0 max-w-full font-mono [overflow-wrap:anywhere]">
              {s.id}
            </bdi>
          )}
        </span>
        {s.meta && <span className={`text-xs ${s.disabled ? 'text-danger-fg' : 'text-fg-subtle'}`}>{s.meta}</span>}
      </span>
    </>
  );
}

/** The chosen item as a card: picture, name, secondary line and facts, and one button to choose again. */
export function PickedCard({
  picked,
  kind,
  label,
  buttonRef,
  disabled,
  onChange,
  testId,
  showIds = false,
}: {
  picked: { id: string; item: AutocompleteItem | null; missing: boolean };
  kind: AutocompleteKind;
  label: string;
  buttonRef: React.Ref<HTMLButtonElement>;
  disabled: boolean;
  onChange: () => void;
  testId?: string;
  showIds?: boolean;
}) {
  const { t } = useLanguage();
  const { id, item, missing } = picked;
  const kindLabel = t(KIND_LABEL[kind]);
  return (
    <div data-help-exempt="the field's chosen value, inside its form"
      className="flex flex-wrap items-center justify-between gap-3 rounded border border-border bg-surface-2 p-3"
      data-testid={testId ? `${testId}-selected` : undefined}
      data-id={id}
    >
      <span className="flex min-w-0 items-center gap-3">
        {kind === 'feature' ? null : item ? <Thumb suggestion={item} /> : <span aria-hidden="true" className="h-9 w-1" />}
        <span className="flex min-w-0 flex-col">
          <span className="flex min-w-0 items-center gap-2">
            <Tip text={id} className="own-dir truncate font-medium text-fg" dir="auto">
              {item?.label ?? (missing ? t('autocomplete.notFound', { kind: kindLabel }) : t('autocomplete.lookingUp'))}
            </Tip>
            {item && <InvitedBadge suggestion={item} />}
          </span>
          {item?.secondary && (
            <span className="text-xs text-fg-muted [overflow-wrap:anywhere]">
              <bdi>{item.secondary}</bdi>
            </span>
          )}
          {(showIds || missing) && (
            <span className="font-mono text-xs text-fg-muted [overflow-wrap:anywhere]">
              <bdi dir="ltr">{id}</bdi>
            </span>
          )}
          {item?.meta && <span className="text-xs text-fg-subtle">{item.meta}</span>}
        </span>
      </span>
      <button
        ref={buttonRef}
        type="button"
        onClick={onChange}
        disabled={disabled}
        className="rounded border border-border bg-surface px-3 py-1.5 text-sm text-fg hover:bg-surface-2 max-sm:min-h-11 focus:outline-none focus-visible:ring-2 focus-visible:ring-focus"
        data-testid={testId ? `${testId}-change` : undefined}
      >
        {label}
      </button>
    </div>
  );
}

/** Users invited by an admin who have not signed in yet (docs/admin/INVITES.md). */
function InvitedBadge({ suggestion }: { suggestion: Pick<AdminSuggestion, 'badge'> }) {
  const { t } = useLanguage();
  if (suggestion.badge !== 'invited') return null;
  return (
    <span data-help-exempt="inside a suggestion (an option), which takes no other control" className="shrink-0 rounded-full border border-border bg-surface-2 px-2 text-xs text-fg-muted" data-testid="autocomplete-badge-invited">
      {t('autocomplete.badges.invited')}
    </span>
  );
}

export function PickedChip({
  picked,
  kindLabel,
  inputId,
  disabled,
  onChange,
  onClear,
  testId,
  showIds = false,
}: {
  picked: { id: string; item: AdminSuggestion | null; missing: boolean };
  kindLabel: string;
  inputId: string;
  disabled: boolean;
  onChange: () => void;
  onClear: () => void;
  testId?: string;
  showIds?: boolean;
}) {
  const { t } = useLanguage();
  const { id, item, missing } = picked;
  const name = item?.label ?? (missing ? t('autocomplete.notFound', { kind: kindLabel }) : t('autocomplete.lookingUp'));
  return (
    <div className="flex min-h-10 items-center gap-2 rounded border border-border bg-surface-2 py-1 ps-1 pe-1" data-testid={testId ? `${testId}-chip` : undefined} data-id={id}>
      {item ? <Thumb suggestion={item} /> : <span aria-hidden="true" className="h-9 w-1" />}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-center gap-2">
          <Tip text={id} className="own-dir line-clamp-2 text-sm text-fg [overflow-wrap:anywhere]" dir="auto">
            {name}
          </Tip>
          {item && <InvitedBadge suggestion={item} />}
        </span>
        <span className="flex min-w-0 flex-wrap gap-x-2 text-xs text-fg-muted">
          {item?.secondary && (
            <span className={showIds ? 'own-dir min-w-0 max-w-full truncate' : 'own-dir [overflow-wrap:anywhere]'} dir="auto">
              {item.secondary}
            </span>
          )}
          {(showIds || missing) && (
            <bdi dir="ltr" className="min-w-0 max-w-full font-mono [overflow-wrap:anywhere]">
              {id}
            </bdi>
          )}
        </span>
      </span>
      <button
        type="button"
        id={inputId}
        onClick={onChange}
        disabled={disabled}
        className="rounded px-2 py-1 text-sm text-link hover:text-link-hover max-sm:min-h-11 max-sm:min-w-11 focus:outline-none focus-visible:ring-2 focus-visible:ring-focus"
        aria-label={t('autocomplete.changeLabel', { kind: kindLabel, name })}
        data-testid={testId ? `${testId}-change` : undefined}
      >
        {t('autocomplete.change')}
      </button>
      <button
        type="button"
        onClick={onClear}
        disabled={disabled}
        className="rounded px-2 py-1 text-sm text-fg-muted hover:text-fg max-sm:min-h-11 max-sm:min-w-11 focus:outline-none focus-visible:ring-2 focus-visible:ring-focus"
        aria-label={t('autocomplete.clearLabel', { kind: kindLabel, name })}
        data-testid={testId ? `${testId}-clear` : undefined}
      >
        <span aria-hidden="true">×</span>
      </button>
    </div>
  );
}
