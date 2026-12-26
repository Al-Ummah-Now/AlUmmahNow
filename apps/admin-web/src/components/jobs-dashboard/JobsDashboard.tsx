'use client';

/**
 * Operations › Jobs, live (docs/admin/JOBS-DASHBOARD.md, The page). The address holds the filters and the open
 * job. Everything is read from admin-api; the websocket only says when. The last good reading stays on screen
 * while a read fails or the browser is offline, with its time, and nothing can be changed from it.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useSearchParams } from 'next/navigation';
import { JOB_HEAD_EVENT, type AdminLiveUpdate, type JobActionSettings, type JobsPage, type JobsSummary } from '@al-ummah/shared-types';
import { Chip, Notice, smallButtonClass } from '@/components/content/parts';
import { HelpCard } from '@/components/help/HelpCard';
import { browserTimeZone, LocalTime } from '@/components/LocalTime';
import { ErrorAlert, linkClass } from '@/components/ui';
import { useLanguage } from '@/i18n/I18nProvider';
import type { MessageKey } from '@/i18n/translate';
import { reportError } from '@/lib/errors/reporter';
import { appendJobs, fromPage, newJobs, refreshJobs, type ShownJobs } from '@/lib/jobs/list';
import { count } from '@/lib/jobs/numbers';
import { hasFilters, jobsApiQuery, jobsFrom, jobsHref, listKey, readJobsView, type JobsView } from '@/lib/jobs/query';
import { useRefresher } from '@/lib/jobs/useRefresher';
import { AdminClientError, jobsRequest } from '@/lib/list/api-client';
import { adminLiveClient, useAdminLive } from '@/lib/live/useAdminLive';
import { ActionSettings } from './ActionSettings';
import { JobDetails, type DetailsHandle } from './JobDetails';
import { Filters, JobRow } from './JobsList';
import { panelClass } from './parts';
import { RetryFailed } from './RetryFailed';
import { PipelinesTable, SummaryTiles } from './Summary';
import { PageSizeControl } from '@/components/list/TablePager';
import { DEFAULT_PAGE_SIZE, parsePageSize } from '@/lib/list/page-size';

/** A connection that takes longer than this is said to be lost */
const GRACE_MS = 10_000;
const TICK_MS = 30_000;

/** `children`: what else the page shows, above the settings that end it */
export function JobsDashboard({ superAdmin, pageSize: initialPageSize = DEFAULT_PAGE_SIZE, children }: { superAdmin: boolean; pageSize?: number; children?: ReactNode }) {
  const { t, locale } = useLanguage();
  const params = useSearchParams().toString();
  const view = useMemo(() => {
    const q = new URLSearchParams(params);
    return readJobsView((name) => q.get(name));
  }, [params]);
  // Rows per read (the shared "Rows per page"): part of the list's key, so a new size reads afresh
  const sizeOf = (v: JobsView) => v.pageSize ?? initialPageSize;
  const pageSize = sizeOf(view);
  const keyOf = (v: JobsView) => `${listKey({ ...v, pageSize: undefined })}|${sizeOf(v)}`;
  const key = keyOf(view);

  const [summary, setSummary] = useState<JobsSummary | null>(null);
  const [list, setList] = useState<{ key: string; from: number | undefined; pages: number; shown: ShownJobs; waitingFrom?: number } | null>(null);
  const [settings, setSettings] = useState<JobActionSettings | null>(null);
  /** The last read's answer when it was not one: its HTTP status, 0 for no answer */
  const [problem, setProblem] = useState<number | null>(null);
  const [asOf, setAsOf] = useState<number | null>(null);
  const [online, setOnline] = useState(true);
  const [more, setMore] = useState<'idle' | 'loading' | 'failed'>('idle');
  const [channels, setChannels] = useState<ReadonlyMap<string, string>>(new Map());
  /** The server's clock, for waits */
  const [now, setNow] = useState(0);
  const skew = useRef(0);

  const viewRef = useRef(view);
  const listRef = useRef(list);
  const rowsRef = useRef<HTMLDivElement>(null);
  const detailsRef = useRef<DetailsHandle>(null);
  const inFlight = useRef<AbortController | null>(null);
  /** Where the list was when a job was opened from it */
  const left = useRef<{ job: string; y: number } | null>(null);
  useEffect(() => {
    viewRef.current = view;
    listRef.current = list;
  });

  const readAt = useCallback((at: number) => {
    skew.current = at - Date.now();
    setNow(at);
    setAsOf(at);
    setProblem(null);
  }, []);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now() + skew.current), TICK_MS);
    return () => window.clearInterval(timer);
  }, []);

  /** Rows keep their place while someone is in the list: focus on a row, the list's top scrolled away, or later pages open */
  const reading = () => {
    const rows = rowsRef.current;
    return !!rows && ((listRef.current?.pages ?? 1) > 1 || rows.contains(document.activeElement) || rows.getBoundingClientRect().top < 0);
  };
  const clear = () => {
    setSummary(null);
    setList(null);
    setAsOf(null);
  };
  const failed = (e: unknown) => {
    const status = e instanceof AdminClientError ? e.status : 0;
    // Said once per outage, not once per try
    setProblem((was) => {
      if (was === null && status !== 0) reportError(e, { shown: true, status });
      return status;
    });
    // What may no longer be seen does not stay on screen
    if (status === 401 || status === 403) clear();
  };

  const read = async () => {
    const asked = viewRef.current;
    const askedKey = keyOf(asked);
    const held = listRef.current?.key === askedKey && reading();
    const from = held ? listRef.current!.from : jobsFrom(asked, Date.now() + skew.current);
    const ctl = new AbortController();
    inFlight.current = ctl;
    try {
      const [s, page] = await Promise.all([
        jobsRequest<JobsSummary>('GET', 'summary', { query: { zone: browserTimeZone() }, signal: ctl.signal }),
        jobsRequest<JobsPage>('GET', 'list', { query: { ...jobsApiQuery(asked, from), limit: sizeOf(asked) }, signal: ctl.signal }),
      ]);
      if (ctl.signal.aborted || keyOf(viewRef.current) !== askedKey) return;
      setSummary(s);
      setList((was) => {
        if (was?.key !== askedKey) return { key: askedKey, from, pages: 1, shown: fromPage(page) };
        const hold = held || reading();
        return hold ? { ...was, shown: refreshJobs(was.shown, page, true), waitingFrom: from } : { key: askedKey, from, pages: 1, shown: fromPage(page) };
      });
      setChannels((was) => {
        const next = new Map(was);
        for (const j of page.jobs) if (j.channel) next.set(j.channel.id, j.channel.name ?? j.channel.id);
        return next.size === was.size && [...next].every(([id, name]) => was.get(id) === name) ? was : next;
      });
      readAt(page.asOf);
    } catch (e) {
      if (!ctl.signal.aborted) failed(e);
    }
  };

  const onHint = (update: AdminLiveUpdate) => {
    const open = viewRef.current.job;
    if (!open) return overview.hint();
    if (update.resync || update.events.some((e) => e.kind !== JOB_HEAD_EVENT || !e.id || e.id === open)) detailsRef.current?.hint();
  };
  const { live } = useAdminLive(['jobs'], onHint, { jobHeads: true });
  // The open job is read instead of the list, never both
  const overview = useRefresher({ run: read, gapMs: 5000, live, enabled: !view.job });

  // Other filters, or back from a job: what was being read no longer counts
  const showing = view.job ? null : key;
  useEffect(() => {
    if (showing === null) return;
    inFlight.current?.abort();
    setMore('idle');
    overview.now();
  }, [showing, overview]);

  useEffect(() => {
    const update = () => setOnline(navigator.onLine !== false);
    update();
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (live) return setLate(false);
    const timer = window.setTimeout(() => setLate(true), GRACE_MS);
    return () => window.clearTimeout(timer);
  }, [live]);

  useEffect(() => {
    jobsRequest<JobActionSettings>('GET', 'actions').then(setSettings, () => setSettings(null));
  }, []);

  const go = (next: JobsView, how: 'push' | 'replace' = 'push') => window.history[`${how}State`](null, '', jobsHref(next));
  // A size this admin chose before is in the address too, so a link to this page shows the same rows
  const ownSize = !view.pageSize && initialPageSize !== DEFAULT_PAGE_SIZE ? parsePageSize(initialPageSize) : undefined;
  useEffect(() => {
    if (ownSize) window.history.replaceState(null, '', jobsHref({ ...viewRef.current, pageSize: ownSize }));
  }, [ownSize]);
  const open = (id: string) => {
    left.current = { job: id, y: window.scrollY };
    go({ ...view, job: id });
    window.scrollTo(0, 0);
  };
  const toList = () => document.getElementById('live-jobs')?.scrollIntoView({ block: 'start' });
  // Back in the list at the row that was opened
  useEffect(() => {
    const was = left.current;
    if (view.job || !was) return;
    left.current = null;
    window.scrollTo(0, was.y);
    rowsRef.current?.querySelector<HTMLElement>(`[data-job="${CSS.escape(was.job)}"] a`)?.focus({ preventScroll: true });
  }, [view.job]);

  const loadMore = async () => {
    const at = listRef.current;
    if (!at?.shown.nextCursor) return;
    setMore('loading');
    try {
      const page = await jobsRequest<JobsPage>('GET', 'list', { query: { ...jobsApiQuery(viewRef.current, at.from), limit: sizeOf(viewRef.current), cursor: at.shown.nextCursor } });
      setList((was) => (was?.key === at.key && was.shown.nextCursor === at.shown.nextCursor ? { ...was, pages: was.pages + 1, shown: appendJobs(was.shown, page) } : was));
      setMore('idle');
    } catch (e) {
      reportError(e, { shown: true, status: e instanceof AdminClientError ? e.status : 0 });
      setMore('failed');
    }
  };
  const reconnect = () => {
    adminLiveClient().setVisible(true);
    overview.now();
    detailsRef.current?.now();
  };

  const shown = list?.key === key ? list.shown : null;
  const stale = !online || problem !== null;
  const refused = problem === 401 || problem === 403;
  const lost = !online || (late && !live);
  const behind = summary?.sources.filter((s) => s.behind) ?? [];
  const nothing = !!summary && !!shown && !shown.rows.length && !hasFilters(view) && !summary.totals.succeeded && !summary.totals.failed;
  const waiting = shown ? newJobs(shown) : 0;
  const channelNames = useMemo(() => (view.channel && !channels.has(view.channel) ? new Map([...channels, [view.channel, view.channel]]) : channels), [channels, view.channel]);

  return (
    <div className="space-y-4 text-sm" data-testid="jobs-dashboard" data-live={live}>
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-xl font-bold">{t('jobsDash.title')}</h2>
        {/* Nothing shown yet: nothing on the page is live */}
        {(asOf !== null || lost) && (
          <Chip tone={live && online ? 'good' : lost ? 'warn' : 'neutral'} help="operations.jobs-live" testId="jobs-live">
            {live && online ? t('jobsDash.live') : lost ? t('jobsDash.disconnected') : t('jobsDash.connecting')}
          </Chip>
        )}
        {asOf !== null && (
          <span className="text-fg-muted" data-testid="jobs-as-of">
            {t('jobsDash.lastUpdate')} <LocalTime clock value={asOf} />
          </span>
        )}
        {!view.job && shown && !nothing && (
          <button type="button" className={`${linkClass} ms-auto`} onClick={toList}>
            {t('jobsDash.toList')}
          </button>
        )}
      </div>
      {(lost || (stale && !refused)) && asOf !== null && (
        <ErrorAlert testId="jobs-paused">
          {t(stale ? 'jobsDash.paused' : 'jobsDash.slower')}{' '}
          <button type="button" className={linkClass} onClick={reconnect} data-testid="jobs-reconnect">
            {t('jobsDash.reconnect')}
          </button>
        </ErrorAlert>
      )}
      {view.job ? (
        <JobDetails
          key={view.job}
          ref={detailsRef}
          id={view.job}
          live={live}
          stale={!online}
          backHref={listKey(view)}
          onBack={() => {
            // The way it was opened, taken back; a link straight to the job has no list behind it
            if (left.current) window.history.back();
            else go({ ...view, job: undefined }, 'replace');
          }}
          onRead={(r) => ('asOf' in r ? readAt(r.asOf) : r.status === 404 ? setProblem(null) : setProblem(r.status))}
        />
      ) : (
        <>
          {!summary && problem === null && online && <Loading />}
          {!summary && (problem !== null || !online) && (
            <ErrorAlert testId="jobs-error">
              {refused ? t('jobsDash.forbidden') : t('jobsDash.loadFailed')}{' '}
              {!refused && (
                <button type="button" className={linkClass} onClick={reconnect}>
                  {t('jobsDash.retry')}
                </button>
              )}
            </ErrorAlert>
          )}
          {behind.length > 0 && (
            <Notice tone="warn" testId="jobs-behind">
              {t('jobsDash.sourcesBehind', { names: behind.map((s) => t(`jobsDash.sources.${s.name}` as MessageKey)).join(t('common.sep')) })}
            </Notice>
          )}
          {summary && nothing && (
            <HelpCard help="operations.jobs-list" className={`${panelClass} p-10 text-center`} data-testid="jobs-empty">
              <h3 className="ps-[30px] text-lg font-semibold">{t('jobsDash.empty')}</h3>
              <p className="mt-2 text-fg-muted">{t('jobsDash.emptyBody')}</p>
            </HelpCard>
          )}
          {summary && !nothing && (
            <>
              <SummaryTiles summary={summary} now={now} />
              <PipelinesTable
                summary={summary}
                now={now}
                onPick={(pipeline, state) => {
                  go({ pipeline, state, pageSize: view.pageSize });
                  toList();
                }}
              />
              <HelpCard help="operations.jobs-list" className={`${panelClass} scroll-mt-20`} id="live-jobs" data-testid="jobs-list">
                <div className="flex flex-wrap items-center justify-between gap-2 p-4">
                  <h3 className="text-lg font-semibold" data-testid="jobs-list-title">
                    {shown && shown.total !== null ? t('jobsDash.list.titleCount', { count: count(locale, shown.total) }) : t('jobsDash.list.title')}
                  </h3>
                  {settings?.on && !view.kind && !view.targetId && (
                    <RetryFailed settings={settings} pipeline={view.pipeline} channel={view.channel} hours={view.hours} stale={stale} onStarted={() => overview.now()} />
                  )}
                </div>
                <Filters view={view} channels={channelNames} onChange={(next) => go(next)} />
                <div ref={rowsRef} aria-busy={!shown}>
                  {waiting > 0 && (
                    <p className="border-t border-border p-3 text-center">
                      <button
                        type="button"
                        className={smallButtonClass}
                        onClick={() => setList((was) => (was?.shown.waiting ? { key: was.key, from: was.waitingFrom, pages: 1, shown: fromPage(was.shown.waiting) } : was))}
                        data-testid="jobs-show-new"
                      >
                        {t('jobsDash.list.showNew', { count: waiting })}
                      </button>
                    </p>
                  )}
                  {!shown && (
                    <p className="p-5" role="status">
                      {problem === null ? t('jobsDash.loading') : t('jobsDash.loadFailed')}
                    </p>
                  )}
                  {shown && !shown.rows.length && (
                    <p className="p-5" data-testid="jobs-none">
                      {t('jobsDash.list.none')}
                    </p>
                  )}
                  {shown && shown.rows.length > 0 && (
                    <ul className="gap-x-2 lg:grid lg:grid-cols-[1.3fr_1fr_1fr_1.5fr_auto]">
                      {shown.rows.map((j) => (
                        <JobRow key={j.id} job={j} view={view} now={now} onOpen={open} />
                      ))}
                    </ul>
                  )}
                  {shown && (
                    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border p-3 text-sm">
                      <span>
                        {shown.nextCursor && (
                          <button type="button" className={smallButtonClass} disabled={more === 'loading' || stale} onClick={() => void loadMore()} data-testid="jobs-more">
                            {more === 'loading' ? t('jobsDash.list.loadingMore') : t('jobsDash.list.more')}
                          </button>
                        )}
                        {more === 'failed' && (
                          <span role="alert" className="ms-3 text-danger-fg">
                            {t('jobsDash.list.moreFailed')}
                          </span>
                        )}
                      </span>
                      <PageSizeControl table="jobs.live" pageSize={pageSize} onChange={(size) => go({ ...view, pageSize: size }, 'replace')} testId="jobs-page-size" />
                    </div>
                  )}
                </div>
              </HelpCard>
            </>
          )}
        </>
      )}
      {children}
      {/* The page's one Save: last (owner 2026-12-20) */}
      {!view.job && summary && !nothing && superAdmin && settings?.canManage && <ActionSettings settings={settings} onSaved={setSettings} />}
    </div>
  );
}

function Loading() {
  const { t } = useLanguage();
  return (
    <HelpCard help="operations.jobs-list" className={`${panelClass} p-5`} role="status" data-testid="jobs-loading">
      {t('jobsDash.loading')}
      <div className="mt-5 grid grid-cols-2 gap-4 lg:grid-cols-4" aria-hidden="true">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="h-24 rounded bg-surface-2" />
        ))}
      </div>
    </HelpCard>
  );
}
