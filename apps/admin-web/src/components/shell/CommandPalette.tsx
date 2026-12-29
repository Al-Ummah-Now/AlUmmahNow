'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import type { AdminSuggestion, AdminSuggestKind } from '@al-ummah/shared-types';
import { useLanguage } from '@/i18n/I18nProvider';
import { createTranslator, type MessageKey } from '@/i18n/translate';
import { DEBOUNCE_MS, hrefFor, suggestUrl } from '@/components/search/autocomplete-model';
import { jumpAgain } from '@/components/settings/jump';
import { logger } from '@/lib/logger-client';
import { useSettingsIndex } from '@/lib/settings-search/client';
import { Icon, type IconName } from './icons';
import { pageEntries, type NavAccess, type NavItem } from './nav-model';
import { asksForEntities, matchPages, move, namesAPage, paletteKinds, paletteOptions, settingOptions, type PaletteOption } from './palette-model';

const english = createTranslator('en');

const KIND_ICON: Record<AdminSuggestKind, IconName> = {
  user: 'user', channel: 'tv', video: 'film', playlist: 'list', post: 'people', comment: 'chat', contact: 'inbox', error: 'alert', invite: 'key', report: 'flag', help: 'help',
};
const KIND_GROUP: Record<AdminSuggestKind, MessageKey> = {
  user: 'palette.groups.user', channel: 'palette.groups.channel', video: 'palette.groups.video', playlist: 'palette.groups.playlist',
  post: 'palette.groups.post', comment: 'palette.groups.comment', contact: 'palette.groups.contact', error: 'palette.groups.error', invite: 'palette.groups.invite', report: 'palette.groups.report', help: 'palette.groups.help',
};

type Results = Partial<Record<AdminSuggestKind, AdminSuggestion[]>>;

/**
 * Search everything and jump there. A modal dialog holding a combobox: focus stays in the input,
 * arrows move the active option (aria-activedescendant), Enter opens it, Escape closes and
 * returns focus to whatever opened the palette.
 */
export function CommandPalette({ open, onClose, items, access }: { open: boolean; onClose: () => void; items: NavItem[]; access: NavAccess }) {
  const { t, locale } = useLanguage();
  const router = useRouter();
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Results>({});
  const [loading, setLoading] = useState(false);
  const [active, setActive] = useState(0);
  const [allSettings, setAllSettings] = useState(false);
  // Read when the search first opens, never with a page
  const index = useSettingsIndex(open);
  const inputRef = useRef<HTMLInputElement>(null);
  const returnFocus = useRef<Element | null>(null);
  const listId = useId();
  const kinds = useMemo(() => paletteKinds(access), [access]);

  // Opening: remember where focus was, start empty, focus the input
  useEffect(() => {
    if (!open) return;
    returnFocus.current = document.activeElement;
    setQuery('');
    setResults({});
    setActive(0);
    setAllSettings(false);
    requestAnimationFrame(() => inputRef.current?.focus());
    return () => {
      const el = returnFocus.current;
      if (el instanceof HTMLElement) el.focus();
    };
  }, [open]);

  // Suggestions: one request per kind, debounced, the previous round cancelled
  useEffect(() => {
    if (!open || !asksForEntities(query) || kinds.length === 0) {
      setResults({});
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setResults({});
    // Each kind shows as soon as it answers: a slow kind never holds back the others
    const timer = setTimeout(() => {
      let pending = kinds.length;
      for (const kind of kinds) {
        fetch(suggestUrl(kind, query), { signal: controller.signal, headers: { Accept: 'application/json' }, cache: 'no-store' })
          .then(async (res) => {
            const body = (await res.json().catch(() => ({}))) as { result?: { items?: AdminSuggestion[] } };
            return res.ok ? body.result?.items ?? [] : [];
          })
          .catch((error: unknown) => {
            if (!controller.signal.aborted) logger.warn('[palette] Suggestions failed', { kind, error: error instanceof Error ? error.message : String(error) });
            return [] as AdminSuggestion[];
          })
          .then((items) => {
            if (controller.signal.aborted) return;
            setResults((previous) => ({ ...previous, [kind]: items }));
            pending -= 1;
            if (pending === 0) setLoading(false);
          });
      }
    }, DEBOUNCE_MS);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [open, query, kinds]);

  // The sidebar's pages, then the tabs of the split areas ("Delivery › Jobs")
  const entries = useMemo(() => pageEntries(items, access), [items, access]);
  const pages = useMemo(
    () =>
      matchPages(
        query,
        entries,
        (i) => (i.parent ? t('palette.subPage', { area: t(i.parent), page: t(i.label) }) : t(i.label)),
        (i) => (i.parent ? english('palette.subPage', { area: english(i.parent), page: english(i.label) }) : english(i.label)),
      ),
    [query, entries, t],
  );
  const settings = useMemo(() => settingOptions(query, index.settings, allSettings), [query, index.settings, allSettings]);
  const pagesFirst = useMemo(() => settings.total === 0 || namesAPage(query, pages, (i) => [t(i.label), english(i.label)]), [query, pages, settings.total, t]);
  const options = useMemo(() => paletteOptions(pages, results, kinds, settings.options, pagesFirst), [pages, results, kinds, settings, pagesFirst]);

  useEffect(() => setActive((a) => (options.length ? Math.min(Math.max(a, 0), options.length - 1) : -1)), [options.length]);

  const choose = useCallback(
    (option: PaletteOption | undefined) => {
      if (!option) return;
      if (option.type === 'all-settings') {
        // The rest take this row's place, so the active row is the first of them
        setAllSettings(true);
        return;
      }
      const href = option.type === 'page' ? (option.item.to ?? option.item.href) : option.type === 'setting' ? option.setting.href : hrefFor(option.suggestion);
      onClose();
      // The address already names this setting: nothing would change, so the page is asked to go there again, after
      // the closing search has given the focus back
      if (option.type === 'setting' && href === `${window.location.pathname}${window.location.search}${window.location.hash}`) requestAnimationFrame(jumpAgain);
      else router.push(href);
    },
    [onClose, router],
  );

  if (!open) return null;

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((a) => move(a, options.length, e.key === 'ArrowDown' ? 1 : -1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      choose(options[active]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'Tab') {
      // The input is the dialog's only stop: options are chosen with the arrows
      e.preventDefault();
    }
  };

  const activeId = active >= 0 && options[active] ? `${listId}-${options[active].id}` : undefined;
  const groups: { key: string; label: string; options: PaletteOption[] }[] = [];
  for (const option of options) {
    const key = option.type === 'page' ? 'pages' : option.type === 'entity' ? option.suggestion.kind : 'settings';
    let group = groups.find((g) => g.key === key);
    if (!group) {
      group = { key, label: option.type === 'page' ? t('palette.groups.pages') : option.type === 'entity' ? t(KIND_GROUP[option.suggestion.kind]) : t('palette.groups.settings'), options: [] };
      groups.push(group);
    }
    group.options.push(option);
  }
  const typedEnough = asksForEntities(query);
  const waiting = loading || (typedEnough && index.status === 'loading');
  const nothing = typedEnough && !waiting && options.length === 0;
  const count = options.filter((o) => o.type === 'page' || o.type === 'entity').length + settings.total;

  return (
    <div
      className="fixed inset-0 z-[60] flex items-start justify-center bg-[var(--aun-scrim)] px-4 pt-[10vh] backdrop-blur-sm"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div data-help-exempt="the search dialog, not a card on a page"
        role="dialog"
        aria-modal="true"
        aria-label={t('palette.label')}
        data-testid="command-palette"
        className="aun-glass-panel w-full max-w-xl overflow-hidden text-menu-text"
        onKeyDown={onKeyDown}
      >
        <div className="flex items-center gap-3 border-b border-menu-border px-4">
          <Icon name="search" className="size-5 text-menu-muted" />
          <input
            ref={inputRef}
            data-testid="command-input"
            role="combobox"
            aria-expanded={options.length > 0}
            aria-controls={listId}
            aria-activedescendant={activeId}
            aria-autocomplete="list"
            aria-label={t('palette.label')}
            placeholder={t('palette.placeholder')}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
              setAllSettings(false);
            }}
            className="h-14 min-w-0 flex-1 bg-transparent text-base text-menu-text placeholder:text-menu-muted focus:outline-none"
            autoComplete="off"
            spellCheck={false}
          />
          <kbd data-help-exempt="a key hint in the search dialog, which Escape closes" className="rounded border border-menu-border px-1.5 text-xs text-menu-muted" dir="ltr">Esc</kbd>
        </div>
        <ul id={listId} role="listbox" aria-label={t('palette.results')} className="max-h-[min(60vh,28rem)] overflow-y-auto p-2 empty:p-0 [&:empty+*]:border-t-0">
          {groups.map((group) => (
            <li key={group.key} role="presentation">
              <div className="px-3 pb-1 pt-2 text-xs font-semibold text-menu-muted" aria-hidden="true">{group.label}</div>
              <ul role="group" aria-label={group.label}>
                {group.options.map((option) => {
                  const index = options.indexOf(option);
                  const selected = index === active;
                  const icon = option.type === 'page' ? option.item.icon : option.type === 'entity' ? KIND_ICON[option.suggestion.kind] : option.type === 'setting' ? 'sliders' : 'plus';
                  const label =
                    option.type === 'page' ? option.label
                    : option.type === 'entity' ? option.suggestion.label
                    : option.type === 'setting' ? option.setting.name[locale]
                    : t('palette.allSettings', { count: option.count });
                  const secondary = option.type === 'entity' ? option.suggestion.secondary : null;
                  return (
                    <li
                      key={option.id}
                      id={`${listId}-${option.id}`}
                      role="option"
                      aria-selected={selected}
                      data-testid="command-option"
                      data-option={option.type}
                      onMouseMove={() => setActive(index)}
                      // The typing field keeps the focus, for the choice that leaves the search open
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => choose(option)}
                      className={`flex cursor-pointer items-center gap-3 rounded-lg px-3 py-2 text-sm ${selected ? 'bg-menu-hover' : ''}`}
                    >
                      <Icon name={icon} className="size-[18px] text-menu-muted" />
                      {option.type === 'setting' ? (
                        // Its place is under the name: both wrap, so neither is cut nor pushes the other out
                        <span className="min-w-0 flex-1 break-words">
                          <span className="block" data-testid="command-setting-name">{label}</span>
                          <span className="block text-xs text-menu-muted" data-testid="command-setting-place">{option.setting.place[locale]}</span>
                        </span>
                      ) : (
                        <span className="min-w-0 flex-1 truncate">{label}</span>
                      )}
                      {secondary && <span className="max-w-[45%] truncate text-xs text-menu-muted">{secondary}</span>}
                      {selected && <Icon name="enter" className="size-4 text-menu-muted rtl:-scale-x-100" />}
                    </li>
                  );
                })}
              </ul>
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-menu-border px-4 py-2 text-xs text-menu-muted" aria-live="polite">
          {waiting ? (
            <span>{t('palette.searching')}</span>
          ) : nothing ? (
            <span data-testid="command-empty">{t('palette.nothing', { query: query.trim() })}</span>
          ) : (
            <span>{typedEnough ? t('palette.count', { count }) : t('palette.hint')}</span>
          )}
          {index.status === 'failed' && <span data-testid="command-settings-failed">{t('palette.settingsFailed')}</span>}
        </div>
      </div>
    </div>
  );
}
