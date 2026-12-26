'use client';

/**
 * Videos admin › Channels › a channel › Transcribe (AUN-CAPTIONS §5.1): the
 * last run with each video's state, Retry for what failed, and a new run after a check of what it
 * would take from the owner's caption minutes. Super admins only (the page shows it to no one else).
 */
import { useEffect, useId, useRef, useState } from 'react';
import {
  BULK_TRANSCRIBE_AUTO,
  BULK_TRANSCRIBE_STATES,
  BULK_TRANSCRIBE_STATUS_PAGE,
  CAPTION_LANGUAGE_CODES,
  formatDurationWords,
  planBulkTranscribe,
  type BulkTranscribeCandidate,
  type BulkTranscribePreview,
  type BulkTranscribeState,
  type BulkTranscribeRun,
  type CaptionMinutesUsage,
} from '@al-ummah/shared-types';
import Link from '@/components/AppLink';
import { useUrlState } from '@/hooks/useUrlState';
import { languageName } from '@/app/(protected)/errors/ui';
import { ActionFeedback, ConfirmButton, useContentAction } from '@/components/content/actions';
import { Chip, Notice, SectionCard, smallButtonClass, type ChipTone } from '@/components/content/parts';
import { Select } from '@/components/select/Select';
import { LocalTime } from '@/components/LocalTime';
import { fieldClass, linkClass } from '@/components/ui';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatNumber } from '@/i18n/translate';
import type * as Calls from '@/lib/api/transcribe-missing';

const PAGE = BULK_TRANSCRIBE_STATUS_PAGE;
/** The page of the last run's videos; the run itself comes from the server */
const URL_STATE = { transcribePage: 'page' } as const;
const REFRESH_MS = 15_000;
const TONE: Record<BulkTranscribeState, ChipTone> = {
  failed: 'bad', no_minutes: 'warn', running: 'info', waiting_budget: 'warn', queued: 'neutral', waiting: 'neutral',
  ready: 'good', cancelled: 'neutral', not_ready: 'neutral', unavailable: 'neutral', has_captions: 'neutral',
};

interface Props {
  channelId: string;
  /** undefined: the last run could not be read */
  run: BulkTranscribeRun | null | undefined;
  api: {
    preview: typeof Calls.previewTranscribe;
    read: typeof Calls.readTranscribeRun;
    start: typeof Calls.startTranscribe;
    retry: typeof Calls.retryTranscribe;
  };
}

interface Check {
  operationId: string;
  usage: CaptionMinutesUsage;
  items: BulkTranscribeCandidate[];
  notReady: number;
  captioned: number;
  indexComplete: boolean;
}

export function TranscribeMissingPanel({ channelId, run: initial, api }: Props) {
  const { t, locale } = useLanguage();
  const action = useContentAction();
  const languageId = useId();
  const [run, setRun] = useState(initial);
  const [offset, setOffset] = useState(0);
  const [check, setCheck] = useState<Check | null>(null);
  const [checked, setChecked] = useState(0);
  const [skippedFrom, setSkippedFrom] = useState(0);
  const [language, setLanguage] = useState<string>(BULK_TRANSCRIBE_AUTO);
  const [url, setUrl] = useUrlState(URL_STATE);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const runId = run?.id;
  const active = !!run?.active;
  const { read } = api;
  useEffect(() => {
    if (!active || !runId) return;
    let stopped = false;
    const timer = setInterval(() => {
      // A missed refresh is not an error to show: the next one is seconds away
      read(channelId, runId, offset).then((result) => { if (!stopped && result.ok && result.data.run) setRun(result.data.run); }, () => undefined);
    }, REFRESH_MS);
    return () => { stopped = true; clearInterval(timer); };
  }, [active, channelId, offset, read, runId]);

  const move = async (from: number) => {
    if (!runId) return;
    const data = await action.run('transcribe-page', () => api.read(channelId, runId, from), { refresh: false });
    if (data?.run) {
      // A later run can be shorter
      const at = from < data.run.total ? from : 0;
      setUrl({ transcribePage: String(at / PAGE + 1) });
      if (at !== from) return;
      setRun(data.run);
      setOffset(from);
    }
  };
  const openPage = useRef(() => void move((Number(url.transcribePage) - 1) * PAGE));
  useEffect(() => {
    if (url.transcribePage && runId) openPage.current();
    // Only the page the address opens with: after that it follows the list
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const follow = (data: { run: BulkTranscribeRun } | null) => {
    if (!data) return;
    setRun(data.run);
    setOffset(0);
    setUrl({ transcribePage: undefined });
    setCheck(null);
  };

  const look = async () => {
    setCheck(null);
    setChecked(0);
    setSkippedFrom(0);
    const items: BulkTranscribeCandidate[] = [];
    let notReady = 0;
    let captioned = 0;
    let seen = 0;
    let indexComplete = true;
    let cursor: string | null = null;
    for (;;) {
      const from: string | null = cursor;
      const data = await action.run<{ preview: BulkTranscribePreview }>('transcribe-check', () => api.preview(channelId, from), { refresh: false });
      if (!data || !mounted.current) return;
      const page: BulkTranscribePreview = data.preview;
      items.push(...page.items);
      notReady += page.notReady;
      captioned += page.captioned;
      seen += page.checked;
      indexComplete &&= page.indexComplete;
      setChecked(seen);
      if (!page.nextCursor) {
        setCheck({ operationId: crypto.randomUUID(), usage: page.usage, items, notReady, captioned, indexComplete });
        return;
      }
      cursor = page.nextCursor;
    }
  };

  const titleOf = (item: { videoId: string; title: string | null; titleLocalized?: Record<string, string> }) => item.titleLocalized?.[locale]?.trim() || item.title || t('channels.transcribe.unavailable');
  const pager = (from: number, count: number, total: number, onMove: (from: number) => void) => total > PAGE && (
    <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-sm">
      <button type="button" className={smallButtonClass} disabled={!!action.busy || from === 0} onClick={() => onMove(Math.max(0, from - PAGE))}>{t('channels.transcribe.previous')}</button>
      <span>{t('channels.transcribe.page', { from: from + 1, to: from + count, total })}</span>
      <button type="button" className={smallButtonClass} disabled={!!action.busy || from + count >= total} onClick={() => onMove(from + PAGE)}>{t('channels.transcribe.next')}</button>
    </div>
  );

  const plan = check ? planBulkTranscribe(check.items, check.usage) : null;
  const atWork = !!run && ['queued', 'running', 'retrying'].includes(run.status);
  const totals = run ? BULK_TRANSCRIBE_STATES.filter((state) => run.counts[state] > 0) : [];
  const pending = run ? run.counts.waiting + run.counts.queued + run.counts.waiting_budget + run.counts.running : 0;

  return (
    <SectionCard help="channels.transcribe" title={t('channels.transcribe.title')} id="channel-transcribe" testId="channel-transcribe">
      {run === undefined && <Notice testId="channel-transcribe-error">{t('channels.transcribe.readFailed')}</Notice>}
      {run === null && <p className="mb-4 text-sm text-fg-muted" data-testid="channel-transcribe-none">{t('channels.transcribe.none')}</p>}
      {run && (
        <div className="mb-4 space-y-3" data-testid="channel-transcribe-run">
          <p className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm">
            <span className="font-semibold" data-testid="channel-transcribe-progress">{run.checking && atWork ? t('channels.transcribe.looking') : run.total ? t('channels.transcribe.progress', { done: run.total - pending, total: run.total }) : t('channels.transcribe.nothingFound')}</span>
            <LocalTime value={run.createdAt} withTime />
            <span className="text-fg-muted">{run.language === BULK_TRANSCRIBE_AUTO ? t('channels.transcribe.auto') : languageName(run.language, locale)}</span>
          </p>
          <ul className="flex flex-wrap gap-x-2 gap-y-1 text-sm" data-testid="channel-transcribe-totals">
            {totals.map((state, i) => (
              <li key={state} className="flex gap-x-2" data-state={state}>
                <span className="tabular-nums">{t(`channels.transcribe.totals.${state}`, { count: run.counts[state] })}</span>
                {i < totals.length - 1 && <span aria-hidden className="text-fg-muted">·</span>}
              </li>
            ))}
          </ul>
          {run.items.length > 0 && <ul className="divide-y divide-border rounded border border-border" aria-label={t('channels.transcribe.videos')}>
            {run.items.map((item) => (
              <li key={item.videoId} data-testid="channel-transcribe-item" data-state={item.state} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-3 py-2 text-sm">
                <div className="min-w-0 flex-1 basis-48">
                  <Link href={`/videos/${encodeURIComponent(item.videoId)}`} className={`${linkClass} [overflow-wrap:anywhere]`}><bdi>{titleOf(item)}</bdi></Link>
                  {item.error && <p className="text-xs text-fg-muted">{t(`imports.captionErrors.${item.error}`)}</p>}
                </div>
                <span className="flex items-center gap-2">
                  {item.language && <span className="text-xs text-fg-muted">{languageName(item.language, locale)}</span>}
                  <Chip help="channels.transcribe-state" tone={TONE[item.state]}>{t(`channels.transcribe.states.${item.state}`)}</Chip>
                </span>
              </li>
            ))}
          </ul>}
          {pager(offset, run.items.length, run.total, (from) => void move(from))}
          {!atWork && (run.retryable > 0 || run.checking) && (
            <button type="button" className={smallButtonClass} disabled={!!action.busy} data-testid="channel-transcribe-retry"
              onClick={() => void action.run('transcribe-retry', () => api.retry(channelId, run.id), { success: t('channels.transcribe.retried') }).then(follow)}>
              {run.retryable ? t('channels.transcribe.retry', { count: run.retryable }) : t('channels.transcribe.resume')}
            </button>
          )}
        </div>
      )}

      {check && plan ? (
        <div className="space-y-3 border-t border-border pt-4 text-sm" data-testid="channel-transcribe-check">
          {check.items.length === 0 ? <p>{t('channels.transcribe.nothing')}</p> : (
            <>
              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
                <dt className="text-fg-muted">{t('channels.transcribe.count')}</dt>
                <dd data-testid="channel-transcribe-count">{formatNumber(plan.fit.length, locale)}</dd>
                <dt className="text-fg-muted">{t('channels.transcribe.captioned')}</dt>
                <dd>{formatNumber(check.captioned, locale)}</dd>
                <dt className="text-fg-muted">{t('channels.transcribe.length')}</dt>
                <dd>{formatDurationWords(locale, check.items.reduce((n, item) => n + item.durationSeconds, 0))}</dd>
                <dt className="text-fg-muted">{t('channels.transcribe.needed')}</dt>
                <dd>{formatNumber(plan.totalMinutes, locale)}</dd>
                {!check.usage.unlimited && (
                  <>
                    <dt className="text-fg-muted">{t('channels.transcribe.left')}</dt>
                    <dd data-testid="channel-transcribe-left">{formatNumber(Math.max(0, check.usage.remaining ?? 0), locale)}</dd>
                  </>
                )}
              </dl>
              {plan.skipped.length > 0 && (
                <section data-testid="channel-transcribe-skipped">
                  <h3 className="mb-1 font-semibold">{t('channels.transcribe.skipped', { count: plan.skipped.length })}</h3>
                  <ul className="divide-y divide-border rounded border border-border">
                    {plan.skipped.slice(skippedFrom, skippedFrom + PAGE).map((item) => (
                      <li key={item.videoId} className="flex items-start justify-between gap-4 px-3 py-2">
                        <bdi className="min-w-0 [overflow-wrap:anywhere]">{titleOf(item)}</bdi>
                        <span className="shrink-0 text-fg-muted">{t('channels.transcribe.minutes', { count: item.minutes })}</span>
                      </li>
                    ))}
                  </ul>
                  {pager(skippedFrom, Math.min(PAGE, plan.skipped.length - skippedFrom), plan.skipped.length, setSkippedFrom)}
                </section>
              )}
            </>
          )}
          {check.notReady > 0 && <p className="text-fg-muted">{t('channels.transcribe.notReady', { count: check.notReady })}</p>}
          {!check.indexComplete && <p className="text-fg-muted">{t('channels.transcribe.incomplete')}</p>}
          {plan.fit.length > 0 && (
            <div className="flex flex-wrap items-end gap-3">
              <div className="flex flex-col gap-1">
                <label htmlFor={languageId} className="text-fg-muted">{t('channels.transcribe.language')}</label>
                <Select id={languageId} value={language} onChange={(event) => setLanguage(event.target.value)} className={fieldClass} data-testid="channel-transcribe-language">
                  <option value={BULK_TRANSCRIBE_AUTO}>{t('channels.transcribe.auto')}</option>
                  {CAPTION_LANGUAGE_CODES.map((code) => <option key={code} value={code}>{languageName(code, locale)}</option>)}
                </Select>
              </div>
              <ConfirmButton
                label={t('channels.transcribe.start', { count: plan.fit.length })}
                title={t('channels.transcribe.confirmTitle', { count: plan.fit.length })}
                body={check.usage.unlimited ? t('channels.transcribe.confirmBodyUnlimited') : t('channels.transcribe.confirmBody', { count: plan.minutes })}
                confirmLabel={t('channels.transcribe.confirm')}
                busy={action.busy === 'transcribe-start'}
                disabled={!!action.busy}
                testId="channel-transcribe-start"
                onConfirm={() => void action.run('transcribe-start', async () => {
                  const result = await api.start(channelId, { operationId: check.operationId, language });
                  if (result.ok) action.setMessage(t(result.data.existing ? 'channels.transcribe.existing' : 'channels.transcribe.started'));
                  return result;
                }).then(follow)}
              />
            </div>
          )}
        </div>
      ) : !active && (
        <button type="button" className={smallButtonClass} disabled={!!action.busy} onClick={() => void look()} data-testid="channel-transcribe-look">
          {action.busy === 'transcribe-check' ? (checked ? t('channels.transcribe.checking', { count: checked }) : t('content.working')) : t('channels.transcribe.check')}
        </button>
      )}
      <div className="mt-3"><ActionFeedback error={action.error} message={action.message} /></div>
    </SectionCard>
  );
}
