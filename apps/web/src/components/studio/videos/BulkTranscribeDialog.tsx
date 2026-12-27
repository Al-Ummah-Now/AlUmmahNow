'use client';

/**
 * The Transcribe action (AUN-CAPTIONS §5.1): what a run would take from the channel
 * owner's caption minutes and which videos don't fit, then one queued run and its progress, with
 * Retry for what failed. Opens on the run at work, when there is one.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import {
  BULK_TRANSCRIBE_AUTO,
  BULK_TRANSCRIBE_STATES,
  BULK_TRANSCRIBE_STATUS_PAGE,
  CAPTIONS_AR,
  CAPTIONS_EN,
  FEATURE_OFF_CODE,
  dateTimeFormat,
  fillTemplate,
  formatDurationWords,
  joinMeta,
  metaMark,
  planBulkTranscribe,
  type BulkTranscribeCandidate,
  type BulkTranscribeRequest,
  type BulkTranscribeRun,
  type BulkTranscribeState,
  type CaptionMinutesUsage,
  type TemplateParams,
} from '@al-ummah/shared-types';
import Link from '@/components/common/AppLink';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { BulkTranscribeError, bulkTranscribe } from '@/lib/api/bulk-transcribe';
import { SUPPORTED_LANGUAGES } from '@/lib/api/subtitles-types';
import { bulkTranscribeText } from '@/lib/bulk-transcribe-text';
import { reportError } from '@/lib/errors/reporter';
import { studioVideoTitle } from '@/lib/studio/videos';

const PAGE = BULK_TRANSCRIBE_STATUS_PAGE;
const POLL_MS = 10_000;
/** Problems and skips stand out from what is going well */
const PROBLEM: ReadonlySet<BulkTranscribeState> = new Set(['failed', 'no_minutes']);
const PENDING: readonly BulkTranscribeState[] = ['waiting', 'queued', 'waiting_budget', 'running'];

interface Preview {
  usage: CaptionMinutesUsage;
  items: BulkTranscribeCandidate[];
  notReady: number;
  captioned: number;
  inProgress: number;
  indexComplete: boolean;
}

interface Props {
  locale: string;
  channelId: string;
  /** Only these videos; null: the whole channel */
  videoIds?: string[] | null;
  open: boolean;
  onClose: () => void;
  /** 404 feature_off: switched off meanwhile */
  onFeatureOff: () => void;
}

function Pager({ from, count, total, onMove, busy, locale }: { from: number; count: number; total: number; onMove: (offset: number) => void; busy?: boolean; locale: string }) {
  const text = bulkTranscribeText(locale);
  if (total <= PAGE) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
      <Button variant="outline" disabled={busy || from === 0} onClick={() => onMove(Math.max(0, from - PAGE))}>{text.previous}</Button>
      <span>{fillTemplate(locale, text.page, { from: from + 1, to: from + count, total })}</span>
      <Button variant="outline" disabled={busy || from + count >= total} onClick={() => onMove(from + PAGE)}>{text.next}</Button>
    </div>
  );
}

export function BulkTranscribeDialog({ locale, channelId, videoIds = null, open, onClose, onFeatureOff }: Props) {
  const text = bulkTranscribeText(locale);
  const fill = (template: string, values: TemplateParams) => fillTemplate(locale, template, values);
  const failures = (locale === 'ar' ? CAPTIONS_AR : CAPTIONS_EN).jobs.failed;
  const languageId = useId();
  const [view, setView] = useState<'loading' | 'preview' | 'run'>('loading');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [checked, setChecked] = useState(0);
  const [run, setRun] = useState<BulkTranscribeRun | null>(null);
  const [offset, setOffset] = useState(0);
  const [skippedFrom, setSkippedFrom] = useState(0);
  const [language, setLanguage] = useState<string>(BULK_TRANSCRIBE_AUTO);
  const [existing, setExisting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  /** One id per preview, so confirming twice (or again after a lost answer) is one run */
  const operation = useRef('');
  const chosen = useRef(videoIds);
  chosen.current = videoIds;
  /** The load in progress: a newer one, or closing, makes an older one's answer moot */
  const generation = useRef(0);
  const onFeatureOffRef = useRef(onFeatureOff);
  onFeatureOffRef.current = onFeatureOff;

  const refused = useCallback((cause: unknown, message: string, step: string) => {
    const code = cause instanceof BulkTranscribeError ? cause.message : 'request_failed';
    const status = cause instanceof BulkTranscribeError ? cause.status : 0;
    if (code === FEATURE_OFF_CODE) {
      onFeatureOffRef.current();
      return;
    }
    setError(status === 403 ? text.noAccess : message);
    if (status === 0 || status >= 500) reportError(cause, { shown: true, status, extra: { channelId, step } });
  }, [channelId, text]);

  const loadPreview = useCallback(async (mine: number) => {
    setView('preview');
    setPreview(null);
    setChecked(0);
    setError('');
    setExisting(false);
    setSkippedFrom(0);
    operation.current = crypto.randomUUID();
    const items: BulkTranscribeCandidate[] = [];
    let seen = 0;
    const only = chosen.current ? { videoIds: chosen.current } : {};
    let notReady = 0;
    let captioned = 0;
    let inProgress = 0;
    let indexComplete = true;
    let cursor: string | undefined;
    try {
      for (;;) {
        const { preview: page } = await bulkTranscribe({ action: 'preview', channelId, ...only, ...(cursor ? { cursor } : {}) });
        if (mine !== generation.current || !page) return;
        items.push(...page.items);
        notReady += page.notReady;
        captioned += page.captioned;
        inProgress += page.inProgress;
        seen += page.checked;
        indexComplete &&= page.indexComplete;
        setChecked(seen);
        if (!page.nextCursor) {
          setPreview({ usage: page.usage, items, notReady, captioned, inProgress, indexComplete });
          return;
        }
        cursor = page.nextCursor;
      }
    } catch (cause) {
      if (mine === generation.current) refused(cause, text.loadFailed, 'preview');
    }
  }, [channelId, refused, text]);

  const load = useCallback(async () => {
    const mine = ++generation.current;
    setView('loading');
    setError('');
    setOffset(0);
    try {
      const { run: latest } = await bulkTranscribe({ action: 'status', channelId });
      if (mine !== generation.current) return;
      setRun(latest ?? null);
      if (latest?.active) {
        // Videos were chosen, and what shows is a run already at work
        setExisting(!!chosen.current);
        setView('run');
      }
      else await loadPreview(mine);
    } catch (cause) {
      if (mine === generation.current) refused(cause, text.loadFailed, 'status');
    }
  }, [channelId, loadPreview, refused, text]);

  useEffect(() => {
    if (!open) return;
    void load();
    return () => { generation.current += 1; };
  }, [open, load]);

  const runId = run?.id;
  const following = open && view === 'run' && !!run?.active;
  const refresh = useCallback(async (from: number) => {
    const mine = generation.current;
    const { run: next } = await bulkTranscribe({ action: 'status', channelId, jobId: runId, offset: from });
    if (mine !== generation.current || !next) return;
    setRun(next);
    setOffset(from);
    setError('');
  }, [channelId, runId]);

  useEffect(() => {
    if (!following) return;
    const timer = setInterval(() => {
      refresh(offset).catch((cause: unknown) => refused(cause, text.statusFailed, 'poll'));
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [following, offset, refresh, refused, text]);

  const move = async (from: number) => {
    setBusy(true);
    try {
      await refresh(from);
    } catch (cause) {
      refused(cause, text.statusFailed, 'page');
    } finally {
      setBusy(false);
    }
  };

  const follow = async (request: Extract<BulkTranscribeRequest, { action: 'start' | 'retry' }>) => {
    setBusy(true);
    setError('');
    const mine = generation.current;
    try {
      const out = await bulkTranscribe(request);
      if (mine !== generation.current || !out.run) return;
      setRun(out.run);
      setOffset(0);
      setExisting(request.action === 'start' && !!out.existing);
      setView('run');
    } catch (cause) {
      if (mine === generation.current) refused(cause, text.startFailed, request.action);
    } finally {
      setBusy(false);
    }
  };

  const languageName = (code: string) => {
    const known = SUPPORTED_LANGUAGES.find((l) => l.code === code);
    return known ? (locale === 'ar' ? known.nameAr : known.name) : code;
  };
  const day = (iso: string, options: Intl.DateTimeFormatOptions) => dateTimeFormat(locale, options).format(new Date(iso));

  const plan = preview ? planBulkTranscribe(preview.items, preview.usage) : null;
  const shownRun = view === 'run' ? run : null;
  const pending = shownRun ? PENDING.reduce((n, state) => n + shownRun.counts[state], 0) : 0;
  const finished = shownRun ? shownRun.total - pending : 0;
  const atWork = !!shownRun && ['queued', 'running', 'retrying'].includes(shownRun.status);
  // Until the run has been through the channel, its total is only what it found so far
  const looking = !!shownRun?.checking && atWork;
  const totals = shownRun ? BULK_TRANSCRIBE_STATES.flatMap((state) => {
    // All three read "Waiting to start": a creator never sees why the site makes a video wait
    if (state === 'waiting' || state === 'waiting_budget') return [];
    const count = shownRun.counts[state] + (state === 'queued' ? shownRun.counts.waiting + shownRun.counts.waiting_budget : 0);
    return count ? [{ state, count }] : [];
  }) : [];

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="flex max-h-[calc(100dvh-1rem)] w-[calc(100%-1rem)] max-w-2xl flex-col gap-4 overflow-hidden p-4 sm:p-6" dir={locale === 'ar' ? 'rtl' : 'ltr'} data-testid="studio-transcribe-dialog">
        <div className="shrink-0 space-y-2">
          <DialogTitle className="pe-12 text-start leading-snug">{shownRun ? text.runTitle : text.action}</DialogTitle>
          <DialogDescription className="text-start">{shownRun ? (shownRun.active ? text.runActive : text.runDone) : text.description}</DialogDescription>
        </div>
        {error && <p role="alert" className="shrink-0 text-sm text-[var(--fanous-color-error-text)]">{error}</p>}

        {shownRun ? (
          <>
            <div className="min-h-0 space-y-4 overflow-y-auto">
              {existing && <p role="status" className="text-sm">{text.existing}</p>}
              <div className="space-y-2">
                <p role="status" className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-sm" data-testid="studio-transcribe-progress">
                  <span className="font-semibold">{looking ? text.startChecking : shownRun.total ? fill(text.progress, { done: finished, total: shownRun.total }) : text.nothingFound}</span>
                  <span className="text-muted-foreground">{fill(text.started, { date: day(shownRun.createdAt, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) })}</span>
                </p>
                <div aria-hidden className="h-2 overflow-hidden rounded-full bg-muted-foreground/25">
                  <div className="h-full rounded-full bg-brand" style={{ width: `${shownRun.total && !looking ? (finished / shownRun.total) * 100 : 0}%` }} />
                </div>
                <ul className="flex flex-wrap gap-x-2 gap-y-1 text-sm" data-testid="studio-transcribe-counts">
                  {totals.map(({ state, count }, i) => (
                    <li key={state} data-state={state} className="flex gap-x-2">
                      <span className={PROBLEM.has(state) ? 'text-[var(--fanous-color-error-text)]' : 'text-foreground'}>{fill(text.totals[state], { count })}</span>
                      {i < totals.length - 1 && <span aria-hidden className="text-muted-foreground">{metaMark(locale, '·')}</span>}
                    </li>
                  ))}
                </ul>
              </div>
              <ul aria-label={text.videosList} className="divide-y divide-border">
                {shownRun.items.map((item) => (
                  <li key={item.videoId} data-testid="studio-transcribe-item" data-state={item.state} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2 text-sm">
                    <div className="min-w-0 flex-1 basis-40">
                      <p dir="auto" className="own-dir text-start font-medium [overflow-wrap:anywhere]">{item.title === null ? text.untitled : studioVideoTitle({ title: item.title, titleLocalized: item.titleLocalized }, locale)}</p>
                      <p className={PROBLEM.has(item.state) ? 'text-[var(--fanous-color-error-text)]' : 'text-muted-foreground'}>
                        {item.state === 'failed' && item.error ? failures[item.error] : text.states[item.state]}
                        {item.language && item.state !== 'failed' ? ` (${languageName(item.language)})` : ''}
                      </p>
                    </div>
                    {item.state === 'ready' && item.title !== null && (
                      <Link href={`/${locale}/studio/${encodeURIComponent(channelId)}/content/videos/${encodeURIComponent(item.videoId)}/edit`} className="inline-flex min-h-11 items-center text-sm font-medium text-brand-ink underline-offset-4 hover:underline">{text.review}</Link>
                    )}
                  </li>
                ))}
              </ul>
              <Pager locale={locale} from={offset} count={shownRun.items.length} total={shownRun.total} onMove={(from) => void move(from)} busy={busy} />
            </div>
            <div className="flex shrink-0 flex-wrap justify-end gap-2">
              {!shownRun.active && <Button variant="outline" className="min-h-11" disabled={busy} onClick={() => void loadPreview(++generation.current)} data-testid="studio-transcribe-again">{text.again}</Button>}
              {!atWork && (shownRun.retryable > 0 || shownRun.checking) && (
                <Button className="min-h-11" disabled={busy} onClick={() => void follow({ action: 'retry', channelId, jobId: shownRun.id })} data-testid="studio-transcribe-retry">{shownRun.retryable ? fill(text.retry, { count: shownRun.retryable }) : text.resume}</Button>
              )}
              <Button variant="outline" className="min-h-11" onClick={onClose}>{text.close}</Button>
            </div>
          </>
        ) : preview && plan ? (
          <>
            <div className="min-h-0 space-y-4 overflow-y-auto" data-testid="studio-transcribe-preview">
              {preview.items.length === 0 ? (
                <p className="text-sm">{preview.notReady ? text.noneReady : text.none}</p>
              ) : (
                <>
                  <p className="text-sm font-medium" data-testid="studio-transcribe-count">
                    {plan.fit.length ? joinMeta(locale, [
                      fill(text.will, { count: plan.fit.length }),
                      preview.captioned > 0 && fill(text.captioned, { count: preview.captioned }),
                      preview.inProgress > 0 && fill(text.inProgress, { count: preview.inProgress }),
                    ], '·') : text.noneFit}
                  </p>
                  <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3 [&_dd]:text-lg [&_dd]:font-semibold [&_dt]:text-xs [&_dt]:text-muted-foreground">
                    <div><dt>{text.length}</dt><dd>{formatDurationWords(locale, preview.items.reduce((n, item) => n + item.durationSeconds, 0))}</dd></div>
                    <div data-testid="studio-transcribe-needed"><dt>{text.needed}</dt><dd>{fill('{count}', { count: plan.totalMinutes })}</dd></div>
                    {!preview.usage.unlimited && (
                      <div data-testid="studio-transcribe-left">
                        <dt>{text.left}</dt>
                        <dd>{fill('{count}', { count: Math.max(0, preview.usage.remaining ?? 0) })}</dd>
                        <dd className="!text-xs !font-normal text-muted-foreground">{fill(text.resets, { date: day(preview.usage.resetsAt, { day: 'numeric', month: 'short', timeZone: 'UTC' }) })}</dd>
                      </div>
                    )}
                  </dl>
                  {plan.skipped.length > 0 && (
                    <section className="space-y-2" data-testid="studio-transcribe-skipped">
                      <h3 className="text-sm font-semibold">{fill(text.skippedTitle, { count: plan.skipped.length })}</h3>
                      <ul className="divide-y divide-border">
                        {plan.skipped.slice(skippedFrom, skippedFrom + PAGE).map((item) => (
                          <li key={item.videoId} className="flex items-start justify-between gap-4 py-2 text-sm">
                            <span dir="auto" className="own-dir min-w-0 text-start [overflow-wrap:anywhere]">{studioVideoTitle(item, locale)}</span>
                            <span className="shrink-0 text-muted-foreground">{fill(text.minutes, { count: item.minutes })}</span>
                          </li>
                        ))}
                      </ul>
                      <Pager locale={locale} from={skippedFrom} count={Math.min(PAGE, plan.skipped.length - skippedFrom)} total={plan.skipped.length} onMove={setSkippedFrom} />
                    </section>
                  )}
                  {plan.fit.length > 0 && (
                    <div className="space-y-1">
                      <label htmlFor={languageId} className="block text-sm font-medium">{text.language}</label>
                      <select id={languageId} value={language} onChange={(event) => setLanguage(event.target.value)} data-testid="studio-transcribe-language" className="min-h-11 w-full rounded-md border border-input bg-background px-2 text-sm text-foreground sm:w-auto">
                        <option value={BULK_TRANSCRIBE_AUTO}>{text.auto}</option>
                        {SUPPORTED_LANGUAGES.map((l) => <option key={l.code} value={l.code}>{languageName(l.code)}</option>)}
                      </select>
                      <p className="text-xs text-muted-foreground">{text.languageHint}</p>
                    </div>
                  )}
                </>
              )}
              {(preview.notReady > 0 || !preview.indexComplete) && (
                <div className="space-y-1 text-sm text-muted-foreground">
                  {preview.notReady > 0 && <p>{fill(text.notReady, { count: preview.notReady })}</p>}
                  {!preview.indexComplete && <p>{text.incomplete}</p>}
                </div>
              )}
            </div>
            <div className="flex shrink-0 flex-wrap justify-end gap-2">
              {run && <Button variant="outline" className="min-h-11 sm:me-auto" disabled={busy} onClick={() => setView('run')} data-testid="studio-transcribe-last">{text.lastRun}</Button>}
              <Button variant="outline" className="min-h-11" onClick={onClose}>{plan.fit.length ? text.cancel : text.close}</Button>
              {plan.fit.length > 0 && (
                <Button className="min-h-11" disabled={busy} data-testid="studio-transcribe-confirm"
                  onClick={() => void follow({ action: 'start', channelId, operationId: operation.current, language, ...(videoIds ? { videoIds } : {}) })}>
                  {busy && <Loader2 className="animate-spin" aria-hidden />}
                  {fill(text.confirm, { count: plan.fit.length })}
                </Button>
              )}
            </div>
          </>
        ) : error ? (
          <div className="flex justify-end gap-2">
            <Button variant="outline" className="min-h-11" onClick={onClose}>{text.close}</Button>
            <Button className="min-h-11" onClick={() => void load()}>{text.retryLoad}</Button>
          </div>
        ) : (
          <p role="status" className="flex items-center gap-2 text-sm"><Loader2 className="size-4 animate-spin" aria-hidden />{checked ? fill(text.checking, { count: checked }) : text.startChecking}</p>
        )}
      </DialogContent>
    </Dialog>
  );
}
