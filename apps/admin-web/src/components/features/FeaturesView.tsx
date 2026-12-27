'use client';

/**
 * The Features page (wiki AUN-FEATURES §3, decision O39): a dashboard of feature groups. The overview
 * has a card per group and a bar of groups stays in reach; search and the On, Off and Needs attention
 * filters narrow the rows (FeatureRow.tsx).
 *
 * A direction the entry's `confirm` doesn't cover acts at once and offers Undo for 10 s; the other
 * direction asks first. Each write sends the version it saw: when someone else changed the feature
 * meanwhile, the switch snaps back to the server's value and says who.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { FEATURE_GROUP_TEXT, featureDefinition, type FeatureGroup, type FeatureKey } from '@al-ummah/shared-types';
import type { FeatureHistoryPage, FeatureItem, FeatureWrite, FeatureWriteResult } from '@/lib/api/features';
import {
  FEATURE_FILTERS,
  applyConflict,
  applyWrite,
  clearDecidedNotices,
  confirmContent,
  filterCounts,
  groupAnchor,
  groupFeatures,
  groupOverview,
  linkedFeature,
  needsConfirm,
  offCount,
  type ConfirmContent,
  type FeatureFilter,
  type FeatureRow,
} from '@/lib/features/page-model';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatNumber } from '@/i18n/translate';
import { Icon } from '@/components/shell/icons';
import { linkClass } from '@/components/ui';
import { useUndoableAction } from '@/components/undo/UndoToast';
import { logger } from '@/lib/logger-client';
import { FeatureConfirmDialog } from './FeatureConfirmDialog';
import { AttentionChip, GroupCards, GroupNav } from './FeatureGroups';
import { FeatureHistorySheet } from './FeatureHistorySheet';
import { FeatureRowView, type RowMessage } from './FeatureRow';
import { VersionReloadRequest } from '@/components/VersionReloadRequest';
import { RelatedSettings, SETTING_SECTION_CLASS, focusSettingAnchor, readFocusAnchor, settingAnchorId } from '@/components/settings';

export const FEATURES_UNDO_MS = 10_000;
/** How often a page with a change waiting for approval looks again */
export const PENDING_REFRESH_MS = 30_000;

const FILTER_LABEL = { all: 'features.filters.all', on: 'features.filters.on', off: 'features.filters.off', attention: 'features.filters.attention' } as const;
const NONE_IN_FILTER = { all: 'features.none.all', on: 'features.none.on', off: 'features.none.off', attention: 'features.none.attention' } as const;

const chipClass = (active: boolean) =>
  `inline-flex min-h-11 items-center gap-2 rounded-full border px-3.5 text-sm font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-focus md:min-h-9 ${
    active ? 'border-transparent bg-accent text-on-accent' : 'border-border bg-surface text-fg hover:bg-surface-hover'
  }`;
const countClass = (active: boolean) => `min-w-6 rounded-full px-1.5 text-center text-xs tabular-nums ${active ? 'bg-on-accent/15' : 'bg-surface-2 text-fg-muted'}`;

class WriteRefused extends Error {}

export interface FeatureActions {
  setFeature: (key: FeatureKey, enabled: boolean, expectedVersion: number, opts?: { undo?: boolean }) => Promise<FeatureWriteResult>;
  featureHistory: (key: FeatureKey, cursor?: string | null) => Promise<FeatureHistoryPage>;
}

export function FeaturesView({ initial, needsReload, canManage, me, actions, now }: { initial: FeatureItem[]; needsReload?: boolean; canManage: boolean; me: { id: string; name: string | null }; actions: FeatureActions; now?: string }) {
  const { t, locale } = useLanguage();
  const { run } = useUndoableAction();
  const router = useRouter();
  const [items, setItems] = useState(initial);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<FeatureFilter>('all');
  /** The rows on the page when a switch was pressed: they stay until another filter or search (groupFeatures) */
  const [held, setHeld] = useState<ReadonlySet<FeatureKey> | null>(null);
  const [opened, setOpened] = useState<ReadonlySet<FeatureKey>>(new Set());
  const [busy, setBusy] = useState<FeatureKey | null>(null);
  const [messages, setMessages] = useState<Partial<Record<FeatureKey, RowMessage>>>({});
  // A refresh brings the server's rows (a waiting change approved or rejected elsewhere)
  useEffect(() => {
    setItems(initial);
    // A waiting change decided meanwhile: its "Sent for approval" notice goes with it
    setMessages((m) => clearDecidedNotices(m, initial));
  }, [initial]);
  const [confirm, setConfirm] = useState<ConfirmContent | null>(null);
  const [historyKey, setHistoryKey] = useState<FeatureKey | null>(null);
  /** The row a link named; a new object each time, so the same link works again */
  const [target, setTarget] = useState<{ key: FeatureKey } | null>(null);
  const searchParams = useSearchParams().toString();

  // While a change waits for approval, look again every 30 s so the row clears once it is decided
  const waiting = items.some((i) => i.pending);
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setInterval(() => router.refresh(), PENDING_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [waiting, router]);

  const groups = useMemo(() => groupFeatures(items, query, locale, filter, held), [items, query, locale, filter, held]);
  const overview = useMemo(() => groupOverview(items), [items]);
  const counts = useMemo(() => filterCounts(items, query, locale), [items, query, locale]);
  const off = offCount(items);
  const narrowed = filter !== 'all' || query.trim() !== '';

  const search = (text: string) => {
    setQuery(text);
    setHeld(null);
  };
  const pick = (next: FeatureFilter) => {
    setFilter(next);
    setHeld(null);
  };
  const showAll = useCallback(() => {
    setQuery('');
    setFilter('all');
    setHeld(null);
  }, []);

  /** Bring a feature's row into view, whatever the filter or search hides, with its details open. */
  const reveal = useCallback(
    (key: FeatureKey) => {
      if (!document.getElementById(key)) showAll();
      setOpened((keys) => new Set(keys).add(key));
      setTarget({ key });
    },
    [showAll],
  );

  // /features?focus=captionsTranscribe#captionsTranscribe (from related settings & status lines), on load, when the hash
  // changes and when a link on this page changes the query. The shell's SettingAnchorFocus focuses and highlights the row.
  const known = items.map((i) => i.key).join(' ');
  useEffect(() => {
    const read = () => {
      const anchor = readFocusAnchor(window.location.search, window.location.hash);
      const key = linkedFeature(anchor, known.split(' ').map((k) => ({ key: k as FeatureKey })));
      if (key) reveal(key);
      else setTarget(null);
    };
    read();
    window.addEventListener('hashchange', read);
    return () => window.removeEventListener('hashchange', read);
  }, [searchParams, known, reveal]);
  useEffect(() => {
    if (target) document.getElementById(target.key)?.scrollIntoView({ block: 'center' });
  }, [target]);

  /** The address names the place without a page load; a filter left in `?focus=` would win over it on a reload */
  const setAddress = (anchor: string) => window.history.replaceState(null, '', `${window.location.pathname}#${anchor}`);

  function goToFeature(key: FeatureKey) {
    setAddress(key);
    reveal(key);
    window.requestAnimationFrame(() => focusSettingAnchor(key));
  }

  function goToGroup(id: FeatureGroup) {
    const anchor = groupAnchor(id);
    const linked = window.location.search !== '';
    setAddress(anchor);
    setTarget(null);
    const jump = () => {
      const heading = document.getElementById(anchor);
      if (!heading) return;
      const still = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      heading.scrollIntoView({ behavior: still ? 'auto' : 'smooth', block: 'start' });
      heading.focus({ preventScroll: true });
    };
    // After the bar's own focus (a group picked under More), and after the shell's jump when the query went away
    window.requestAnimationFrame(() => (linked ? window.requestAnimationFrame(() => window.requestAnimationFrame(jump)) : jump()));
  }

  const setMessage = (key: FeatureKey, message: RowMessage | null) =>
    setMessages((m) => {
      const out = { ...m };
      if (message) out[key] = message;
      else delete out[key];
      return out;
    });

  /** One write; false when it was refused (the row then says why). */
  async function write(key: FeatureKey, enabled: boolean, expectedVersion: number, undo = false): Promise<FeatureWrite | null> {
    setBusy(key);
    setMessage(key, null);
    try {
      const result = await actions.setFeature(key, enabled, expectedVersion, undo ? { undo: true } : {});
      if (result.ok) {
        if (needsReload) router.refresh();
        else setItems((list) => applyWrite(list, key, result.data.enabled, result.data.version, me, now ?? new Date().toISOString()));
        return result.data;
      }
      if (result.kind === 'pending') {
        setItems((list) => list.map((i) => (i.key === key ? { ...i, pending: { requestId: result.requestId, enabled: result.enabled } } : i)));
        setMessage(key, { kind: 'pending', requestId: result.requestId, enabled: result.enabled });
      } else if (result.kind === 'changed') {
        if (!needsReload) setItems((list) => applyConflict(list, key, result.current));
        setMessage(key, { kind: 'conflict' });
        // the answer has the value, not who changed it or when: reload the rows for that
        router.refresh();
      } else if (result.kind === 'precondition') {
        setMessage(key, { kind: 'precondition', reason: result.reason });
      } else {
        logger.warn('[features] Switch change refused', { key, status: result.status, code: result.code });
        setMessage(key, { kind: 'error', message: result.message || t('features.writeFailed') });
      }
      return null;
    } catch (error) {
      logger.error('[features] Switch change failed', { key, error: error instanceof Error ? error.message : String(error) });
      setMessage(key, { kind: 'error', message: t('features.writeFailed') });
      return null;
    } finally {
      setBusy(null);
    }
  }

  async function act(key: FeatureKey, next: boolean) {
    const item = items.find((i) => i.key === key);
    if (!item) return;
    const name = featureDefinition(key).name[locale];
    try {
      await run({
        action: async () => {
          const done = await write(key, next, item.version);
          if (!done) throw new WriteRefused();
          return done;
        },
        undo: async (done) => {
          const back = await write(key, done.previous, done.version, true);
          if (!back) throw new WriteRefused();
        },
        message: t(next ? 'features.toastOn' : 'features.toastOff', { name }),
        undoneMessage: t('features.toastUndone', { name }),
        windowMs: FEATURES_UNDO_MS,
      });
    } catch (error) {
      if (!(error instanceof WriteRefused)) logger.error('[features] Undoable change failed', { key, error: error instanceof Error ? error.message : String(error) });
    }
  }

  function toggle(row: FeatureRow, next: boolean) {
    // Under a filter or a search the pressed row, its answer and Undo stay in view, and nothing moves around it
    if (narrowed) setHeld(new Set(groups.flatMap((g) => g.rows.map((r) => r.item.key))));
    if (needsConfirm(row.def, next)) setConfirm(confirmContent(row.item.key, next));
    else void act(row.item.key, next);
  }

  return (
    <div data-testid="features-page" data-can-manage={String(canManage)}>
      {needsReload && <VersionReloadRequest />}
      <div className="mb-6">
        <h1 className="text-3xl font-bold text-fg">{t('features.title')}</h1>
        <p className="mt-2 max-w-prose text-fg-muted">{t('features.intro')}</p>
        <p className="mt-2 text-sm text-fg-muted" data-testid="features-summary" data-off={off}>
          {off === 0 ? t('features.summaryAllOn') : t('features.summaryOff', { off, total: items.length })}
        </p>
      </div>

      {!canManage && (
        <p data-help-exempt="read-only note" className="mb-6 flex items-start gap-2 rounded-lg border border-border bg-surface p-3 text-sm text-fg" data-solid-surface data-testid="features-read-only">
          <Icon name="lock" className="mt-0.5 size-4 shrink-0 text-fg-muted" />
          <span>{t('features.readOnly')}</span>
        </p>
      )}

      <div className="mb-6 max-w-xl" role="search">
        <label htmlFor="features-search" className="sr-only">
          {t('features.searchLabel')}
        </label>
        <div className="relative">
          <span className="pointer-events-none absolute inset-y-0 start-3 flex items-center text-fg-muted">
            <Icon name="search" className="size-4" />
          </span>
          <input
            id="features-search"
            type="search"
            value={query}
            onChange={(e) => search(e.target.value)}
            placeholder={t('features.searchPlaceholder')}
            autoComplete="off"
            dir="auto"
            className="w-full rounded-lg border border-border bg-surface py-2.5 pe-3 ps-9 text-fg placeholder:text-fg-subtle focus:outline-none focus-visible:ring-2 focus-visible:ring-focus"
            data-testid="features-search"
          />
        </div>
      </div>

      <ul className="mb-6 flex flex-wrap gap-2" aria-label={t('features.filters.label')} data-testid="features-filters">
        {FEATURE_FILTERS.map((id) => (
          <li key={id}>
            <button type="button" className={chipClass(filter === id)} aria-pressed={filter === id} onClick={() => pick(id)} data-testid={`features-filter-${id}`} data-count={counts[id]}>
              {t(FILTER_LABEL[id])}
              <span className={countClass(filter === id)}>{formatNumber(counts[id], locale)}</span>
            </button>
          </li>
        ))}
      </ul>
      <p role="status" className="sr-only" data-testid="features-shown">
        {narrowed ? t('features.shown', { count: groups.reduce((n, g) => n + g.rows.length, 0) }) : ''}
      </p>

      {!narrowed && <GroupCards groups={overview} onJump={goToGroup} />}

      {groups.length === 0 && (
        <div data-help-exempt="empty search result" className="rounded-lg border border-border bg-surface p-6 text-fg-muted" data-solid-surface data-testid="features-no-matches">
          <p>
            {query.trim() === ''
              ? t(NONE_IN_FILTER[filter])
              : filter === 'all'
                ? t('features.noMatches', { query: query.trim() })
                : t('features.noMatchesFiltered', { query: query.trim(), filter: t(FILTER_LABEL[filter]) })}
          </p>
          <div className="mt-2 flex flex-wrap gap-x-5 gap-y-1">
            {query.trim() !== '' && (
              <button type="button" className={linkClass} onClick={() => search('')} data-testid="features-clear-search">
                {t('features.clearSearch')}
              </button>
            )}
            {filter !== 'all' && (
              <button type="button" className={linkClass} onClick={showAll} data-testid="features-show-all">
                {t('features.showAll')}
              </button>
            )}
          </div>
        </div>
      )}

      {groups.length > 0 && <GroupNav ids={groups.map((g) => g.id)} onJump={goToGroup} />}

      <div className="space-y-5">
        {groups.map((group) => {
          const own = overview.find((g) => g.id === group.id)!;
          return (
            <section key={group.id} aria-labelledby={groupAnchor(group.id)} className="overflow-clip rounded-xl border border-border bg-surface shadow-sm" data-solid-surface data-testid="features-group" data-group={group.id}>
              <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b border-border bg-surface-2 px-4 py-3 sm:px-5">
                <h2 id={groupAnchor(group.id)} tabIndex={-1} className="scroll-mt-32 sm:scroll-mt-36 rounded text-lg font-semibold text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-focus">
                  {FEATURE_GROUP_TEXT[group.id].name[locale]}
                </h2>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  {own.attention > 0 && <AttentionChip count={own.attention} />}
                  <p className="text-sm text-fg-muted" data-testid="features-group-count">
                    {t('features.groupOn', { on: own.on, total: own.total })}
                  </p>
                </div>
              </header>
              <ul className="divide-y divide-border">
                {group.rows.map((row) => (
                  <FeatureRowView
                    key={row.item.key}
                    row={row}
                    locale={locale}
                    canManage={canManage}
                    busy={busy === row.item.key}
                    message={messages[row.item.key] ?? null}
                    targeted={target?.key === row.item.key}
                    open={opened.has(row.item.key)}
                    onOpenChange={(open) =>
                      setOpened((keys) => {
                        const next = new Set(keys);
                        if (open) next.add(row.item.key);
                        else next.delete(row.item.key);
                        return next;
                      })
                    }
                    onToggle={(next) => toggle(row, next)}
                    onHistory={() => setHistoryKey(row.item.key)}
                    onGoTo={goToFeature}
                  />
                ))}
              </ul>
            </section>
          );
        })}
      </div>

      <div id={settingAnchorId('features-catalog')} data-help-exempt="links to related settings" className={`mt-6 rounded-xl border border-border bg-surface p-4 ${SETTING_SECTION_CLASS}`} data-solid-surface>
        <RelatedSettings settingId="features-catalog" className="" />
      </div>

      <FeatureConfirmDialog
        content={confirm}
        onCancel={() => setConfirm(null)}
        onConfirm={(c) => {
          setConfirm(null);
          const item = items.find((i) => i.key === c.key);
          if (item) void write(c.key, c.next, item.version);
        }}
      />
      <FeatureHistorySheet featureKey={historyKey} load={actions.featureHistory} onClose={() => setHistoryKey(null)} />
    </div>
  );
}
