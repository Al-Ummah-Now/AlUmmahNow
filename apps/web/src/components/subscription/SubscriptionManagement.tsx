'use client';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCheck, RefreshCw, Search, Users } from 'lucide-react';
import { fillTemplate, formatInteger } from '@al-ummah/shared-types';
import { HelpLink } from '@/components/help/HelpLink';
import { useAuth } from '@/components/AuthProvider/authContext';
import { useLanguage } from '@/hooks/useLanguage';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { ThemedSelectField } from '@/components/ui/ThemedSelectField';
import { SignInPrompt } from '@/components/common/SignInPrompt';
import { unsubscribeFromChannel } from '@/lib/api/channels';
import { logger } from '@/lib/logger-client';
import { clearMenuDots, subscriptionsChanged } from '@/lib/subscriptions/menu-store';
import { SubscriptionsService, type SubscribedChannel, type SubscriptionFilter, type SubscriptionPage, type SubscriptionSort } from '@/services/api/subscriptions';
import { SubscribedChannelRow } from './SubscribedChannelRow';

const PAGE_SIZE = 24;
const SEARCH_DELAY_MS = 300;

/** Adds a page to the list; a channel already shown (the list moved since) is not shown twice. */
const append = (list: SubscribedChannel[], more: SubscribedChannel[]) => {
  const shown = new Set(list.map((c) => c.id));
  return [...list, ...more.filter((c) => !shown.has(c.id))];
};

export const SubscriptionManagement: React.FC = () => {
  const { user } = useAuth();
  const userId = user?.id;
  const { t, dir, lang } = useLanguage();
  const { confirm, dialog: confirmDialog } = useConfirm();
  const s = t.subscriptions;

  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState<SubscriptionFilter>('all');
  const [sort, setSort] = useState<SubscriptionSort>('activity');

  /** Null until the first answer */
  const [channels, setChannels] = useState<SubscribedChannel[] | null>(null);
  const [total, setTotal] = useState(0);
  const [counts, setCounts] = useState<SubscriptionPage['counts']>({ all: 0, new: 0, live: 0 });
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [more, setMore] = useState<'idle' | 'loading' | 'failed' | 'end'>('idle');
  const [removing, setRemoving] = useState<string | null>(null);
  /** An action that did not go through; the list stays */
  const [actionError, setActionError] = useState<string | null>(null);
  /** The list on screen: an answer to an older question is dropped */
  const current = useRef<AbortController | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => setQ(text.trim()), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [text]);

  const load = useCallback(async () => {
    current.current?.abort();
    const request = new AbortController();
    current.current = request;
    setStatus('loading');
    setMore('idle');
    const page = await SubscriptionsService.list({ page: 1, pageSize: PAGE_SIZE, sort, filter, q, lang }, request.signal);
    if (request.signal.aborted) return;
    if (!page) {
      setStatus('failed');
      return;
    }
    setChannels(page.data);
    setTotal(page.total);
    setCounts(page.counts);
    setStatus('ready');
  }, [sort, filter, q, lang]);

  useEffect(() => {
    if (userId) void load();
    return () => current.current?.abort();
  }, [userId, load]);

  const loadMore = async () => {
    const request = current.current;
    if (!request || !channels) return;
    setMore('loading');
    // Counted from what is shown, so channels unsubscribed from meanwhile leave no gap; the page this
    // starts in can then be mostly shown already, and the next one is read too
    let list = channels;
    const first = Math.floor(channels.length / PAGE_SIZE) + 1;
    for (let page = first; page < first + 2; page += 1) {
      const next = await SubscriptionsService.list({ page, pageSize: PAGE_SIZE, sort, filter, q, lang }, request.signal);
      if (request.signal.aborted) return;
      if (!next) {
        setChannels(list);
        setMore('failed');
        return;
      }
      list = append(list, next.data);
      setTotal(next.total);
      setCounts(next.counts);
      if (list.length >= next.total || list.length - channels.length >= PAGE_SIZE / 2) break;
    }
    setChannels(list);
    setMore(list.length === channels.length ? 'end' : 'idle');
  };

  const handleUnsubscribe = async (channel: SubscribedChannel, name: string) => {
    const confirmed = await confirm({
      title: fillTemplate(lang, t.confirmDialog.unsubscribeTitle, { name }),
      description: t.confirmDialog.unsubscribeBody,
      confirmLabel: t.confirmDialog.unsubscribe,
      testId: 'unsubscribe-dialog',
    });
    if (!confirmed) return;
    setRemoving(channel.id);
    setActionError(null);
    try {
      // The list is the member's (as themselves and as any of their channels):
      // unsubscribing here removes every one of those subscriptions
      const result = await unsubscribeFromChannel(channel.id, undefined, 'all');
      if (!result?.success) {
        setActionError(s.unsubscribeFailed);
        return;
      }
      const left = (channels ?? []).filter((c) => c.id !== channel.id);
      setChannels(left);
      setTotal((n) => Math.max(0, n - 1));
      setCounts((n) => ({
        all: Math.max(0, n.all - 1),
        new: Math.max(0, n.new - (channel.hasNew ? 1 : 0)),
        live: Math.max(0, n.live - (channel.isLive ? 1 : 0)),
      }));
      subscriptionsChanged(channel.id);
      // The last one shown is gone, and more pages match
      if (left.length === 0 && total > 1) void load();
    } catch (error) {
      logger.error('Failed to unsubscribe:', error);
      setActionError(s.unsubscribeFailed);
    } finally {
      setRemoving(null);
    }
  };

  const markAllSeen = async () => {
    if (!userId) return;
    setActionError(null);
    if (!(await SubscriptionsService.visit({ target: 'all' }))) {
      setActionError(s.markSeenFailed);
      return;
    }
    clearMenuDots(userId);
    void load();
  };

  const showAll = () => {
    setText('');
    setQ('');
    setFilter('all');
  };

  if (!userId) {
    return <SignInPrompt title={s.mySubscriptions} message={s.signInToManage} />;
  }

  const loading = status === 'loading';
  const narrowed = filter !== 'all' || q !== '';
  const none = status === 'ready' && channels?.length === 0;
  const noSubscriptions = none && !narrowed;
  const filters: { value: SubscriptionFilter; label: string; count: number }[] = [
    { value: 'all', label: s.filterAll, count: counts.all },
    { value: 'new', label: s.filterNew, count: counts.new },
    { value: 'live', label: s.filterLive, count: counts.live },
  ];

  return (
    <div className="mx-auto max-w-4xl px-4 py-6 sm:px-6" dir={dir}>
      {confirmDialog}
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="street-plate text-3xl font-bold text-[var(--fanous-color-text-primary)]">{s.mySubscriptions}</h1>
          {!channels && loading && <span className="sk mt-2 block h-4 w-24" aria-hidden="true" />}
          {counts.all > 0 && (
            <p className="street-plate mt-1 text-sm text-[var(--fanous-color-text-secondary)]" data-testid="subscriptions-total" data-count={counts.all}>
              {fillTemplate(lang, s.channelsCount, { count: counts.all })}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {counts.new > 0 && (
            <button type="button" className="b b-secondary b-sm" onClick={markAllSeen} data-testid="subscriptions-mark-seen">
              <CheckCheck aria-hidden="true" />{s.markAllSeen}
            </button>
          )}
          <button type="button" className="b b-secondary b-sm" onClick={load} aria-busy={loading} data-testid="subscriptions-refresh">
            <RefreshCw aria-hidden="true" className={loading ? 'animate-spin' : ''} />{s.refresh}
          </button>
        </div>
      </div>

      {!noSubscriptions && (channels || narrowed) && (
        <div className="mb-4 grid gap-3" data-testid="subscriptions-tools">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
            <div role="search" className="relative min-w-0 flex-1">
              <Search aria-hidden="true" className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--fanous-color-text-secondary)]" />
              <input
                type="search"
                className="f-input f-icon-start w-full"
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder={s.searchChannels}
                aria-label={s.searchChannels}
                maxLength={100}
                data-testid="subscriptions-search"
              />
            </div>
            <div className="flex items-center gap-3 sm:w-72">
              <span aria-hidden="true" className="street-plate shrink-0 text-sm text-[var(--fanous-color-text-secondary)]">{s.sortLabel}</span>
              <span className="min-w-0 flex-1 [&_.tsf-trigger]:!h-11"><ThemedSelectField className="w-full" aria-label={s.sortLabel} value={sort} onChange={(e) => setSort(e.target.value as SubscriptionSort)} data-testid="subscriptions-sort">
                <option value="activity">{s.sortActivity}</option>
                <option value="name">{s.sortName}</option>
                <option value="recent">{s.sortRecent}</option>
                <option value="oldest">{s.sortOldest}</option>
              </ThemedSelectField></span>
            </div>
          </div>
          <div role="group" aria-label={s.filterLabel} className="flex flex-wrap gap-2">
            {filters.map((f) => (
              <button key={f.value} type="button" className="chip" aria-pressed={filter === f.value} onClick={() => setFilter(f.value)} data-testid={`subscriptions-filter-${f.value}`}>
                {f.label}
                <span className="tabular-nums">{formatInteger(lang, f.count)}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {actionError && (
        <p role="alert" className="street-plate mb-3 text-sm text-red-600 dark:text-red-400">{actionError}</p>
      )}

      {status === 'failed' ? (
        <div className="empty c" role="alert" data-testid="subscriptions-error">
          <Users aria-hidden="true" />
          <p>{s.loadListFailed}</p>
          <button type="button" className="b b-secondary b-sm" onClick={load}>{s.tryAgain}</button>
        </div>
      ) : !channels ? (
        <div role="status" aria-label={s.loadingSubscriptions} data-testid="subscriptions-loading">
          {/* The tools' place too, so that the list does not jump down when it arrives */}
          <div className="mb-4 grid gap-3" aria-hidden="true">
            <div className="flex flex-col gap-3 sm:flex-row"><span className="sk h-11 sm:flex-1" /><span className="sk h-11 sm:w-72" /></div>
            <div className="flex gap-2"><span className="sk h-9 w-20 !rounded-full" /><span className="sk h-9 w-32 !rounded-full" /><span className="sk h-9 w-28 !rounded-full" /></div>
          </div>
          <div className="c !p-0" aria-hidden="true">
          {Array.from({ length: 6 }, (_, i) => (
            <div key={i} className="flex items-center gap-4 px-3 py-3 sm:px-5">
              <span className="sk h-12 w-12 shrink-0 !rounded-full" />
              <span className="grid flex-1 gap-2"><span className="sk h-4 w-2/5" /><span className="sk h-3 w-3/5" /></span>
              <span className="sk h-9 w-10 !rounded-full sm:w-32" />
            </div>
          ))}
          </div>
        </div>
      ) : noSubscriptions ? (
        <div className="empty c" data-testid="subscriptions-empty">
          <Users aria-hidden="true" />
          <h2 className="text-lg font-bold">{s.noSubscriptions}</h2>
          <p>{s.noSubscriptionsHint}</p>
          <HelpLink topic="identity" section="what-you-can-do" />
        </div>
      ) : channels.length === 0 ? (
        <div className="empty c" data-testid="subscriptions-none-match" aria-busy={loading}>
          <Users aria-hidden="true" />
          <p>{q ? s.noneFound : filter === 'live' ? s.noneLive : s.noneNew}</p>
          <button type="button" className="b b-secondary b-sm" onClick={showAll}>{s.showAllChannels}</button>
        </div>
      ) : (
        <>
          <ul className="c divide-y divide-[var(--fanous-color-divider)] !p-0" aria-busy={loading} data-testid="subscriptions-list">
            {channels.map((channel) => (
              <SubscribedChannelRow key={channel.id} channel={channel} busy={removing !== null} onUnsubscribe={handleUnsubscribe} />
            ))}
          </ul>
          {channels.length < total && more !== 'end' && (
            <div className="mt-6 flex flex-col items-center gap-3">
              {more === 'failed' && <p role="alert" className="street-plate text-sm text-red-600 dark:text-red-400">{s.loadMoreFailed}</p>}
              <button type="button" className="b b-secondary" onClick={loadMore} disabled={loading || more === 'loading'} data-testid="subscriptions-load-more">
                {more === 'loading' ? t.common.loading : more === 'failed' ? s.tryAgain : s.loadMoreChannels}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
};

export default SubscriptionManagement;
