'use client';

/**
 * Studio Go live page for one stream: encoder settings, status, preview, Go live
 * and End stream, then the recording. The page is the same for both live
 * providers (D3): only the encoder's steps and fields follow the ingest protocol.
 * State is polled every 5 s (GET /api/live-streams/:id/state).
 */
import { dateTimeFormat, numberFormat, formatNumber } from '@al-ummah/shared-types';
import { useCallback, useEffect, useId, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from '@/components/common/AppLink';
import { ArrowLeft, Eye } from 'lucide-react';
import type { LiveIngest, LiveStreamState } from '@al-ummah/shared-types';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { LivePlayer } from '@/components/live/LivePlayer';
import { useLanguage } from '@/hooks/useLanguage';
import { LIVE_TIER_CODES, LiveApiError, endStream, getIngest, getState, getStream, isLiveOff, liveErrorCode, startStream, type LiveStreamRow } from '@/lib/live/api';
import { useCreatorTermsPrompt } from '@/components/legal/useCreatorTermsPrompt';
import { logger } from '@/lib/logger-client';
import { learnShape } from '@/lib/video/stream-shape';
import type { LiveOffers } from '@/lib/studio/nav';
import { EncoderSettings } from './EncoderSettings';
import { HeldReview } from './HeldReview';
import { LiveSettings } from './LiveSettings';
import { PremiereManage } from './PremiereManage';
import { studioLiveHref } from './href';

import { metaSeparator } from '@/lib/i18n/meta-separator';
export const STUDIO_POLL_MS = 5_000;
const NO_OFFERS: LiveOffers = { streams: true, premieres: false, chat: false, events: false, schedule: false };

export type GoLivePhase = 'ready' | 'waiting' | 'live' | 'ended';

/** Where the stream is, from its state and whether Go live was pressed on this page. */
export function goLivePhase(state: LiveStreamState | null, started: boolean): GoLivePhase {
  if (!state) return 'ready';
  if (state.status === 'ended' || state.status === 'cancelled' || state.sessionStatus === 'ended' || state.sessionStatus === 'failed') return 'ended';
  if (state.receiving) return 'live';
  if (state.status === 'live' || state.sessionStatus === 'live' || started) return 'waiting';
  return 'ready';
}

/** The state, once the shape of the preview is known: it opens at its own size. An answer without one passes as it is. */
async function withShape(state: LiveStreamState): Promise<LiveStreamState> {
  if (state?.receiving) await learnShape(state.playbackUrl);
  return state;
}

type Load = 'loading' | 'ready' | 'missing' | 'forbidden' | 'failed';

export function GoLive({ locale, channelId, streamId, offers }: { locale: string; channelId: string; streamId: string; offers?: LiveOffers }) {
  const { t, lang } = useLanguage();
  const text = t.studio.live.goLive;
  const errors = t.studio.live.errors;
  const ids = useId();
  const router = useRouter();

  const [load, setLoad] = useState<Load>('loading');
  const [stream, setStream] = useState<LiveStreamRow | null>(null);
  const [ingest, setIngest] = useState<LiveIngest | null>(null);
  const [state, setState] = useState<LiveStreamState | null>(null);
  const [started, setStarted] = useState(false);
  const [busy, setBusy] = useState<'start' | 'end' | null>(null);
  const [error, setError] = useState('');
  const [errorCode, setErrorCode] = useState('');
  const [confirmEnd, setConfirmEnd] = useState(false);
  /** What the creator Terms refused, done again once they are accepted. */
  const terms = useCreatorTermsPrompt<'load' | 'start'>((what): Promise<void> => {
    if (what === 'start') return goLive();
    return reload();
  });
  const { refused: termsRefused, clear: termsClear } = terms;
  const phase = goLivePhase(state, started);

  const fetchAll = useCallback(async (signal?: AbortSignal) => {
    try {
      // Both at once; a premiere has no encoder settings (409 premiere_no_ingest) and its own page
      const [row, settings] = await Promise.all([
        getStream(streamId, signal),
        getIngest(streamId, signal).catch((err: unknown) => {
          if (err instanceof LiveApiError && err.code === 'premiere_no_ingest') return null;
          throw err;
        }),
      ]);
      if (settings) await withShape(settings.state);
      if (signal?.aborted) return;
      setStream(row);
      if (!settings) {
        setLoad('ready');
        return;
      }
      setIngest(settings.ingest);
      setState(settings.state);
      setLoad('ready');
    } catch (err) {
      if (signal?.aborted) return;
      // Live was switched off for this channel: the page re-renders without it (not found)
      if (isLiveOff(err)) {
        router.refresh();
        return;
      }
      const code = liveErrorCode(err);
      if (code === 'terms_required') {
        setError(errors.terms_required);
        setErrorCode('terms_required');
        setLoad('failed');
        termsRefused('load');
      } else if (err instanceof LiveApiError && err.status === 404) setLoad('missing');
      else if (err instanceof LiveApiError && err.status === 403 && !LIVE_TIER_CODES.includes(code)) setLoad('forbidden');
      else {
        if (code === 'generic') logger.error('[StudioGoLive] Could not load the stream', { streamId, error: err });
        setError(code === 'generic' ? '' : errors[code]);
        setErrorCode(code);
        setLoad('failed');
      }
    }
  }, [streamId, errors, router, termsRefused]);

  const reload = () => {
    termsClear();
    setError('');
    setErrorCode('');
    setLoad('loading');
    return fetchAll();
  };

  useEffect(() => {
    const controller = new AbortController();
    void fetchAll(controller.signal);
    return () => controller.abort();
  }, [fetchAll]);

  // Every 5 s until the recording is known
  const premiere = stream?.kind === 'premiere';
  const settled = phase === 'ended' && !!state?.vodUrl;
  useEffect(() => {
    if (load !== 'ready' || settled || premiere) return;
    const timer = setInterval(() => {
      getState(streamId).then(({ state: next }) => withShape(next)).then(setState, (err) => logger.debug('[StudioGoLive] State poll failed', { streamId, error: err }));
    }, STUDIO_POLL_MS);
    return () => clearInterval(timer);
  }, [load, settled, premiere, streamId]);

  const goLive = async () => {
    terms.clear();
    setBusy('start');
    setError('');
    setErrorCode('');
    try {
      const out = await startStream(streamId);
      // A provider that failed to start hands the stream to the other one: its settings replace these
      if (out.ingest) setIngest(out.ingest);
      setState(await withShape(out.state));
      setStarted(true);
    } catch (err) {
      // Live was switched off meanwhile: the page re-renders without it (not found)
      if (isLiveOff(err)) {
        router.refresh();
        return;
      }
      const code = liveErrorCode(err);
      if (code === 'terms_required') terms.refused('start');
      if (code === 'generic') logger.error('[StudioGoLive] Go live failed', { streamId, error: err });
      setError(errors[code]);
      setErrorCode(code);
    } finally {
      setBusy(null);
    }
  };

  const end = async (confirmed: boolean) => {
    setConfirmEnd(false);
    if (!confirmed) return;
    setBusy('end');
    setError('');
    try {
      const out = await endStream(streamId);
      setState(out.state);
    } catch (err) {
      logger.error('[StudioGoLive] End stream failed', { streamId, error: err });
      setError(errors[liveErrorCode(err)]);
    } finally {
      setBusy(null);
    }
  };

  const timeFormat = dateTimeFormat(lang === 'ar' ? 'ar' : 'en', { dateStyle: 'medium', timeStyle: 'short' });
  const back = (
    <Link href={studioLiveHref(locale, channelId)} className="mb-4 inline-flex min-h-11 items-center gap-2 text-sm text-muted-foreground hover:underline" data-testid="studio-golive-back">
      <ArrowLeft className="h-4 w-4 rtl:rotate-180" aria-hidden="true" />
      {text.back}
    </Link>
  );

  if (load === 'loading') {
    return (
      <div aria-busy="true" data-testid="studio-golive-loading">
        {back}
        <Skeleton className="h-40 w-full" />
      </div>
    );
  }
  if (load !== 'ready') {
    const message = load === 'missing' ? text.notFound : load === 'forbidden' ? text.notOwner : error || text.loadFailed;
    return (
      <div data-testid={`studio-golive-${load}`}>
        {back}
        <p className={`py-8 ${errorCode === 'terms_required' ? 'text-[var(--fanous-color-error-text)]' : 'text-foreground'}`} data-code={errorCode}>
          {message}
        </p>
        <div className="flex flex-wrap gap-2">
          {terms.needed && (
            <Button className="min-h-11" onClick={terms.review} data-testid="studio-golive-review-terms">
              {t.upload.termsGateReviewAction}
            </Button>
          )}
          {load === 'failed' && <Button className="min-h-11" variant={terms.needed ? 'outline' : 'default'} onClick={() => void reload()}>{t.studio.live.retry}</Button>}
        </div>
        {terms.dialog}
      </div>
    );
  }

  if (premiere && stream) {
    return (
      <div>
        {back}
        <PremiereManage locale={locale} channelId={channelId} stream={stream} offers={offers ?? NO_OFFERS} />
      </div>
    );
  }

  const statusLine = phase === 'live' ? text.live : phase === 'waiting' ? text.waiting : phase === 'ended' ? text.ended : text.ready;
  const watchHref = `/${locale}/live/${encodeURIComponent(streamId)}`;

  return (
    <div data-testid="studio-golive" data-phase={phase}>
      {back}
      <h1 className="own-dir mb-4 break-words text-xl font-semibold text-foreground" dir="auto">{stream?.title}</h1>

      {/* On air, the picture comes first, so it shows whole with its controls; on a wide screen the status is beside it */}
      <div className={phase === 'live' && state?.playbackUrl ? 'xl:grid xl:grid-cols-[minmax(0,36rem)_minmax(0,1fr)] xl:items-start xl:gap-6' : undefined}>
        {phase === 'live' && state?.playbackUrl && (
          <section aria-labelledby={`${ids}-preview`} className="mb-6">
            <h2 id={`${ids}-preview`} className="mb-2 text-base font-semibold text-foreground max-sm:sr-only">{text.preview}</h2>
            <LivePlayer src={state.playbackUrl} lang={lang} label={text.preview} autoplay muted testId="studio-golive-preview" />
          </section>
        )}

        <section aria-labelledby={`${ids}-status`} className="mb-6 min-w-0 rounded-lg border border-border bg-card p-4">
          <h2 id={`${ids}-status`} className="mb-2 text-base font-semibold text-foreground">{text.status}</h2>
          <div className="flex flex-wrap items-center gap-2">
            {phase === 'live' && <Badge variant="destructive" className="text-[var(--fanous-c-button-destructive-text)]">{t.studio.live.status.live}</Badge>}
            <p role="status" aria-live="polite" className="text-foreground" data-testid="studio-golive-status">{statusLine}</p>
          </div>
          {phase === 'waiting' && ingest && <p className="mt-1 text-foreground" data-testid="studio-golive-next">{text.next[ingest.protocol]}</p>}
          {phase === 'live' && (
            <p className="mt-1 text-sm text-muted-foreground" data-testid="studio-golive-details">
              {state?.startedAt ? text.startedAt.replace('{time}', timeFormat.format(new Date(state.startedAt))) : ''}
              {state?.startedAt && state?.bitrateKbps ? metaSeparator(lang, '·') : ''}
              {state?.bitrateKbps ? text.bitrate.replace('{kbps}', formatNumber(lang, Math.round(state.bitrateKbps), { useGrouping: false })) : ''}
            </p>
          )}
          {phase === 'live' && typeof state?.viewers === 'number' && (
            <p className="mt-1 flex items-center gap-1 text-sm font-medium text-foreground" data-testid="studio-golive-viewers" data-count={state.viewers}>
              <Eye aria-hidden="true" className="h-4 w-4" />
              {text.watching.replace('{count}', numberFormat(locale === 'ar' ? 'ar' : 'en').format(state.viewers))}
            </p>
          )}
          {phase === 'live' && state?.oldObsSettings && (
            <p role="status" className="mt-2 text-sm text-foreground" data-testid="studio-golive-old-obs">{text.oldObs}</p>
          )}
          {error && (
            <div role="alert" className="mt-2 flex flex-wrap items-center gap-2 text-sm text-[var(--fanous-color-error-text)]" data-testid="studio-golive-error" data-code={errorCode}>
              <span>{error}</span>
              {terms.reviewLink('studio-golive-review-terms')}
            </div>
          )}
          <div className="mt-3 flex flex-wrap gap-2">
            {phase === 'ready' && (
              <Button onClick={() => void goLive()} disabled={busy !== null} className="min-h-11" data-testid="studio-golive-start">
                {busy === 'start' ? text.starting : text.goLive}
              </Button>
            )}
            {(phase === 'waiting' || phase === 'live') && (
              <Button variant="destructive" onClick={() => setConfirmEnd(true)} disabled={busy !== null} className="min-h-11" data-testid="studio-golive-end">
                {busy === 'end' ? text.ending : text.end}
              </Button>
            )}
            {phase !== 'ended' && (
              <Button asChild variant="outline" className="min-h-11">
                <Link href={watchHref}>{text.watchPage}</Link>
              </Button>
            )}
          </div>
          {phase === 'ended' && (
            <div className="mt-3" data-testid="studio-golive-recording">
              {state?.vodUrl ? (
                <>
                  <p className="font-medium text-foreground">{text.recordingReady}</p>
                  <Link href={watchHref} className="text-sm underline" data-testid="studio-golive-recording-link">{text.watchRecording}</Link>
                </>
              ) : (
                <p className="text-sm text-muted-foreground">{text.recordingPreparing}</p>
              )}
            </div>
          )}
        </section>
      </div>

      {phase !== 'ended' && ingest && <EncoderSettings ingest={ingest} />}

      {offers?.chat && phase !== 'ended' && <HeldReview streamId={streamId} />}
      {offers && stream && <LiveSettings stream={stream} offers={offers} recorded={settled} onSaved={() => void getStream(streamId).then(setStream, () => undefined)} />}

      <ConfirmDialog
        open={confirmEnd}
        onResult={(confirmed) => void end(confirmed)}
        title={text.endTitle}
        description={text.endBody}
        confirmLabel={text.end}
        testId="studio-golive-end-dialog"
      />
      {terms.dialog}
    </div>
  );
}
