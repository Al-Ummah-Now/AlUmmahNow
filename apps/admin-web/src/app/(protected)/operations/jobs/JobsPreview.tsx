'use client';

import { useEffect, useState } from 'react';
import { formatCompact, formatMoney, formatPercent, formatUnit } from '@al-ummah/shared-types';
import { useLanguage } from '@/i18n/I18nProvider';
import { LocalTime } from '@/components/LocalTime';
import Link from '@/components/AppLink';
import { ConfirmButton } from '@/components/content/actions';
import { Chip } from '@/components/content/parts';
import { ErrorAlert, fieldClass, linkClass, primaryButtonClass, secondaryButtonClass } from '@/components/ui';
import {
  jobs,
  latest,
  pipelines,
  pipelineKeys,
  stateNames,
  snapshot,
  channels,
  type Job,
  type Status,
} from './jobs-fixtures';

const columns = ['running', 'queued', 'failed', 'dlq'] as const;
const panel = 'rounded-lg border border-border bg-surface';
const heading = 'flex flex-wrap items-center justify-between gap-2 p-4';
const emptyFilters = { pipeline: '', status: '', channel: '', hours: '' };
const series = [
  [9, 13, 6, 12, 19, 15, 16, 12, 24, 22, 25, 16, 11, 18, 25, 17, 16, 27, 31, 22, 21, 24, 33, 35],
  [3, 7, 5, 9, 4, 6, 19, 5, 4, 5, 8, 11, 31, 10, 9, 4, 6, 12, 8, 5, 4, 8, 10, 4],
];
const tone = (s: Status) =>
  s === 'failed' || s === 'dlq'
    ? 'bad'
    : s === 'running'
      ? 'info'
      : s === 'succeeded'
        ? 'good'
        : s === 'cancelled'
          ? 'neutral'
          : 'warn';

export function JobsPreview({ initialState }: { initialState: string }) {
  const { locale } = useLanguage();
  const copy = (pair: readonly [string, string, ...unknown[]]) => pair[locale === 'ar' ? 1 : 0];
  const t = (en: string, ar: string) => copy([en, ar]);
  const n = (v: number) => formatCompact(locale, v);
  const pct = (ratio: number) => formatPercent(locale, ratio, { maximumFractionDigits: 2 });
  const money = (v: number) => formatMoney(locale, v, 'USD', { currencyDisplay: 'narrowSymbol' });
  const [mode, setMode] = useState(initialState);
  const [rows, setRows] = useState(jobs);
  const [expanded, setExpanded] = useState(false);
  const [filters, setFilters] = useState(emptyFilters);
  const [selected, setSelected] = useState<number>();
  const [now, setNow] = useState(snapshot);
  const active = rows.find((j) => j.id === selected);
  const live = mode === 'live';
  const offline = mode === 'offline';
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => {
      setNow((time) => time + 5000);
      setRows((previous) =>
        previous.map((j) =>
          latest(j).status === 'running' && j.progress < 99 ? { ...j, progress: j.progress + 1 } : j,
        ),
      );
    }, 5000);
    return () => clearInterval(timer);
  }, [live]);
  const filtered = rows
    .filter(
      (j) =>
        (!filters.pipeline || filters.pipeline === j.p) &&
        (!filters.status || filters.status === latest(j).status) &&
        (!filters.channel || filters.channel === String(j.c)) &&
        (!filters.hours || now - latest(j).at <= Number(filters.hours) * 3600000),
    )
    .sort((a, b) => latest(b).at - latest(a).at);
  const failures = filtered.filter((j) => latest(j).status === 'failed');
  function change(targets: Job[], retry: boolean) {
    setRows(
      rows.map((j) => {
        if (!targets.includes(j)) return j;
        const attempt = {
          at: now,
          status: retry ? ('queued' as const) : ('cancelled' as const),
          reason: retry
            ? (['Waiting for a worker', 'بانتظار عامل متاح'] as const)
            : (['Cancelled by admin', 'ألغى المشرف المهمة'] as const),
        };
        return { ...j, progress: 0, attempts: [...(retry ? j.attempts : j.attempts.slice(0, -1)), attempt] };
      }),
    );
  }
  function wait(list: Job[]) {
    const oldest = Math.min(...list.filter((j) => latest(j).status === 'queued').map((j) => latest(j).at));
    return isFinite(oldest) ? formatUnit(locale, Math.floor((now - oldest) / 60000), 'minute') : '—';
  }
  function select(key: keyof typeof filters, label: string, options: Record<string, string>) {
    return (
      <select
        className={fieldClass + ' w-full min-w-0'}
        aria-label={label}
        value={filters[key]}
        onChange={(e) => setFilters({ ...filters, [key]: e.target.value })}
      >
        <option value="">{label}</option>
        {Object.entries(options).map(([value, name]) => (
          <option key={value} value={value}>
            {name}
          </option>
        ))}
      </select>
    );
  }
  function drill(pipeline: string, status = '') {
    setFilters({ ...emptyFilters, pipeline, status });
    document.getElementById('live-jobs')?.scrollIntoView();
  }
  const retry = t('Retry', 'إعادة المحاولة');
  const attemptLabel = t('Attempt', 'المحاولة');
  const listTitle = t('Live jobs', 'المهام المباشرة');
  const close = t('Back to jobs', 'العودة إلى المهام');
  function details(job: Job) {
    const { at, status, reason } = latest(job);
    const history = job.attempts.slice(0, -1).reverse();
    return (
      <section className={panel + ' space-y-4 p-5'} key={job.id}>
        <div className="flex flex-wrap justify-between gap-2">
          <button className={linkClass} onClick={() => setSelected(undefined)}>
            {close}
          </button>
          <bdi dir="ltr" className="text-fg-muted">
            JOB-{job.id}
          </bdi>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-2xl font-bold">{copy(job.title)}</h2>
          <Chip tone={tone(status)}>{copy(stateNames[status])}</Chip>
        </div>
        <p>
          {copy(pipelines[job.p])} · {copy(channels[job.c])}
        </p>
        {tone(status) === 'bad' && (
          <div className="space-y-1 rounded-lg border border-danger-border bg-surface-2 p-4 border-s-4">
            <p className="text-sm text-fg-muted">{t('Reason', 'السبب')}</p>
            <p className="font-semibold">{copy(reason)}</p>
            <p>
              {t(
                'Automatic retries are used up. Check the source, then retry.',
                'استُنفدت المحاولات التلقائية. تحقّق من المصدر ثم أعد المحاولة.',
              )}
            </p>
            <Link href="/errors" className={linkClass}>
              {t('Open in Errors', 'فتح في صفحة الأخطاء')}
            </Link>
          </div>
        )}
        <h3 className="font-semibold">
          {t('Current attempt', 'المحاولة الحالية')} · {n(job.attempts.length)}
        </h3>
        <ol className="divide-y divide-border rounded-lg bg-surface-2">
          {[
            t('Job received', 'استُلمت المهمة'),
            ...(status === 'queued' || status === 'waiting' ? [] : [t('Worker started', 'بدأ التنفيذ')]),
            copy(reason),
          ].map((line, i, lines) => (
            <li key={line} className="flex flex-wrap gap-x-6 gap-y-1 p-3">
              <LocalTime className="text-fg-muted" clock value={at - (lines.length - i - 1) * 10000} />
              <span className={i === lines.length - 1 && tone(status) === 'bad' ? 'text-danger-fg' : ''}>
                {line}
              </span>
            </li>
          ))}
        </ol>
        {history.length > 0 && (
          <details>
            <summary className={linkClass + ' cursor-pointer'}>
              {t('Previous attempts', 'المحاولات السابقة')} ({n(history.length)})
            </summary>
            {history.map((a, i) => (
              <p key={i} className="my-3">
                {attemptLabel} {n(history.length - i)} · <LocalTime clock value={a.at} /> · {copy(a.reason)}
              </p>
            ))}
          </details>
        )}
        <div className="flex flex-wrap items-center gap-4">
          {live && ['failed', 'running', 'queued'].includes(status) && (
            <button
              className={status === 'failed' ? primaryButtonClass : secondaryButtonClass}
              onClick={() => change([job], status === 'failed')}
            >
              {status === 'failed' ? retry : t('Cancel job', 'إلغاء المهمة')}
            </button>
          )}
          <a
            download={'job-' + job.id + '.json'}
            href={'data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(job, null, 2))}
            className={linkClass}
          >
            {t('Export JSON', 'تنزيل بيانات المهمة')}
          </a>
        </div>
      </section>
    );
  }
  const oldest = rows.filter((j) => latest(j).status === 'queued').sort((a, b) => latest(a).at - latest(b).at)[0];
  const summaries = [
    [t('Throughput', 'معدل الإنجاز'), n(1280), t('Completed in 24 hours', 'اكتملت خلال ٢٤ ساعة')],
    [t('Failure rate', 'معدل الفشل'), pct(16 / 1280), t('Last 24 hours', 'آخر ٢٤ ساعة')],
    [
      t('Oldest wait', 'أطول انتظار'),
      wait(rows),
      oldest ? copy(pipelines[oldest.p]) : t('Queue clear', 'الطابور فارغ'),
    ],
    [
      t('Spend today', 'إنفاق اليوم'),
      money(pipelineKeys.reduce((sum, p) => sum + (pipelines[p][2] ?? 0), 0)),
      t('Estimated job costs', 'تكاليف المهام المقدّرة'),
    ],
  ];
  return (
    <div className="space-y-4 text-sm" data-testid="jobs-preview">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-xl font-bold">{t('Jobs', 'المهام')}</h2>
        {(live || offline) && (
          <>
            <Chip tone={live ? 'good' : 'warn'}>
              {live ? t('Live', 'مباشر') : t('Disconnected', 'انقطع الاتصال')}
            </Chip>
            <span className="text-fg-muted">
              {t('Last update', 'آخر تحديث')} <LocalTime clock value={now} />
            </span>
          </>
        )}
        {!active && (live || offline) && (
          <button
            className={linkClass + ' ms-auto'}
            onClick={() => document.getElementById('live-jobs')?.scrollIntoView({ block: 'start' })}
          >
            {listTitle} ↓
          </button>
        )}
      </div>
      {offline && (
        <ErrorAlert>
          {t('Updates paused. Showing the last snapshot.', 'توقفت التحديثات. تظهر آخر بيانات متاحة.')}{' '}
          <button className={linkClass} onClick={() => setMode('live')}>
            {t('Reconnect', 'إعادة الاتصال')}
          </button>
        </ErrorAlert>
      )}
      {mode === 'loading' ? (
        <section className={panel + ' p-5'} role="status">
          {t('Loading jobs…', 'جارٍ تحميل المهام…')}
          <div className="mt-5 grid grid-cols-2 gap-4 lg:grid-cols-4">
            {summaries.map(([label]) => (
              <div key={label} className="h-24 rounded bg-surface-2" />
            ))}
          </div>
        </section>
      ) : mode === 'error' ? (
        <ErrorAlert>
          {t('Jobs could not be loaded.', 'تعذّر تحميل المهام.')}{' '}
          <button className={linkClass} onClick={() => setMode('live')}>
            {retry}
          </button>
        </ErrorAlert>
      ) : mode === 'empty' ? (
        <section className={panel + ' p-10 text-center'}>
          <h3 className="text-lg font-semibold">{t('No jobs yet', 'لا توجد مهام بعد')}</h3>
          <p className="mt-2 text-fg-muted">
            {t('New jobs will appear here automatically.', 'ستظهر المهام الجديدة هنا تلقائيًا.')}
          </p>
        </section>
      ) : active ? (
        details(active)
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            {summaries.map(([label, value, caption], i) => (
              <section key={label} className={panel + ' p-4'}>
                <h3 className="font-medium">{label}</h3>
                <div className="my-1 flex flex-wrap items-center justify-between gap-1 text-xl font-bold lg:text-2xl">
                  {value}
                  {series[i] && (
                    <svg
                      aria-hidden="true"
                      viewBox="0 0 115 40"
                      className={'hidden w-20 xl:block ' + (i ? 'text-danger-fg' : 'text-link')}
                    >
                      <polyline
                        points={series[i].map((v, k) => [5 * k, 39 - v].join(',')).join(' ')}
                        stroke="currentColor"
                        fill="none"
                        strokeWidth="2"
                      />
                    </svg>
                  )}
                </div>
                <p className="text-xs text-fg-muted">{caption}</p>
              </section>
            ))}
          </div>
          <section className={panel}>
            <div className={heading}>
              <h3 className="text-lg font-semibold">{t('Pipelines', 'مسارات العمل')}</h3>
              <button className={linkClass} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
                {expanded
                  ? t('Show fewer', 'عرض أقل')
                  : t('All pipelines', 'كل المسارات') + ' (' + n(pipelineKeys.length) + ')'}
              </button>
            </div>
            <table className="w-full text-end max-lg:block">
              <thead className="bg-surface-2 text-fg-muted max-lg:hidden">
                <tr>
                  {[
                    t('Pipeline', 'المسار'),
                    ...columns.map((s) => copy(stateNames[s])),
                    summaries[2][0],
                    summaries[3][0],
                  ].map((h) => (
                    <th className="px-3 py-2 text-end font-medium first:text-start" key={h}>
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-border max-lg:block">
                {pipelineKeys.slice(0, expanded ? undefined : 6).map((p) => {
                  const list = rows.filter((j) => j.p === p);
                  const cost = pipelines[p][2];
                  return (
                    <tr key={p} className="hover:bg-surface-hover max-lg:grid max-lg:grid-cols-2 max-lg:p-2">
                      <th scope="row" className="col-span-2 px-3 py-2 text-start font-medium">
                        <button className={linkClass} onClick={() => drill(p)}>
                          {copy(pipelines[p])}
                        </button>
                      </th>
                      {columns.map((s) => {
                        const count = list.filter((j) => latest(j).status === s).length;
                        return (
                          <td key={s} className="px-3 py-1 max-lg:flex max-lg:justify-between">
                            <span className="text-fg-muted lg:hidden">{copy(stateNames[s])}</span>
                            {count ? (
                              <button
                                aria-label={copy(pipelines[p]) + ' · ' + copy(stateNames[s]) + ' ' + n(count)}
                                className={
                                  tone(s) === 'bad'
                                    ? 'rounded bg-danger-bg px-2 font-semibold text-danger-fg'
                                    : linkClass
                                }
                                onClick={() => drill(p, s)}
                              >
                                {n(count)}
                              </button>
                            ) : (
                              <span className="text-fg-muted">{n(0)}</span>
                            )}
                          </td>
                        );
                      })}
                      {[wait(list), cost === null ? '—' : money(cost)].map((v, i) => (
                        <td key={i} className="px-3 py-1 max-lg:flex max-lg:flex-wrap max-lg:justify-between">
                          <span className="text-fg-muted lg:hidden">{summaries[2 + i][0]}</span>
                          {v}
                        </td>
                      ))}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </section>
          <section className={panel + ' scroll-mt-20'} id="live-jobs">
            <div className={heading}>
              <h3 className="text-lg font-semibold">
                {listTitle} ({n(filtered.length)})
              </h3>
              {live && failures.length > 0 && (
                <ConfirmButton
                  testId="preview-retry-all"
                  label={t('Retry all failed', 'إعادة المهام الفاشلة')}
                  title={t('Retry failed jobs?', 'إعادة المهام الفاشلة؟')}
                  body={t('Matching failures', 'المهام الفاشلة المطابقة') + ' (' + n(failures.length) + ')'}
                  confirmLabel={retry}
                  onConfirm={() => change(failures, true)}
                />
              )}
            </div>
            <div className="grid gap-2 px-4 pb-4 sm:grid-cols-2 xl:grid-cols-4">
              {select(
                'pipeline',
                t('All pipelines', 'كل المسارات'),
                Object.fromEntries(pipelineKeys.map((p) => [p, copy(pipelines[p])])),
              )}
              {select(
                'status',
                t('All states', 'كل الحالات'),
                Object.fromEntries(Object.entries(stateNames).map(([s, label]) => [s, copy(label)])),
              )}
              {select(
                'channel',
                t('All channels', 'كل القنوات'),
                Object.fromEntries(channels.map((label, i) => [i, copy(label)])),
              )}
              {select('hours', t('All open & recent', 'النشطة والحديثة'), {
                1: t('Last hour', 'آخر ساعة'),
                24: t('Last 24 hours', 'آخر ٢٤ ساعة'),
              })}
              {Object.values(filters).some(Boolean) && (
                <button className={linkClass + ' text-start'} onClick={() => setFilters(emptyFilters)}>
                  {t('Clear filters', 'مسح عوامل التصفية')}
                </button>
              )}
            </div>
            {!filtered.length && <p className="p-5">{t('No matching jobs', 'لا توجد مهام مطابقة')}</p>}
            {filtered.map((j) => {
              const a = latest(j);
              return (
                <button
                  key={j.id}
                  className="grid w-full items-center gap-2 border-t border-border px-4 py-3 text-start hover:bg-surface-hover lg:grid-cols-[1.3fr_1fr_1fr_1.5fr_auto]"
                  onClick={() => {
                    setSelected(j.id);
                    window.scrollTo(0, 0);
                  }}
                >
                  <span className="font-semibold text-link">
                    {copy(j.title)}
                    <span className="block font-normal text-fg-muted">{copy(channels[j.c])}</span>
                  </span>
                  <span>{copy(pipelines[j.p])}</span>
                  <span>
                    <Chip tone={tone(a.status)}>{copy(stateNames[a.status])}</Chip>
                  </span>
                  <span>
                    {copy(a.reason)}
                    <span className="block text-xs text-fg-muted">
                      {attemptLabel} {n(j.attempts.length)}{' '}
                      {a.status === 'running' && ' · ' + pct(j.progress / 100)}
                    </span>
                  </span>
                  <LocalTime value={a.at} clock inControl className="text-fg-muted" />
                </button>
              );
            })}
          </section>
        </>
      )}
    </div>
  );
}
