'use client';

/**
 * Studio "Suggest Shorts" (wiki AUN-SHORTS-SUGGEST §9.1–§9.2): the editor's button and its side
 * panel. Opening reads the video's latest run; nothing is analysed until "Find moments" (a stored
 * answer for unchanged inputs comes back at no cost). A running analysis is read every few seconds
 * while the panel is open and stops on ready or failed. No subtitles: a plain notice, with the way
 * to the editor's Subtitles section; no upsell anywhere, the allowance is a plain fact.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Sparkles, X } from 'lucide-react';
import { fillTemplate, formatDate, formatInteger, isShortSuggestionRunActive, type ShortSuggestionView } from '@al-ummah/shared-types';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { useLanguage } from '@/hooks/useLanguage';
import { reportError } from '@/lib/errors/reporter';
import { logger } from '@/lib/logger-client';
import {
  dismissShortSuggestion,
  getVideoShortSuggestions,
  requestShortSuggestions,
  ShortSuggestionsRequestError,
  type ShortSuggestionsState,
} from '@/lib/studio/short-suggestions-client';
import { ShortSuggestionCard } from './ShortSuggestionCard';

/** How often a running analysis is read while the panel is open. */
export const SUGGEST_POLL_MS = 3000;

interface Props {
  locale: string;
  channelId: string;
  videoId: string;
  /** The extractor (AUN-SHORTS-EXTRACT) is on and the role may use it: cards link into it */
  canExtractShort: boolean;
  /** The role may transcribe here: the no-subtitles notice points to the Subtitles section */
  canTranscribe: boolean;
  /** Open on mount (Content → Short suggestions "Open video") */
  defaultOpen?: boolean;
}

type Notice =
  | { kind: 'needs_captions' }
  | { kind: 'quota'; used: number; limit: number; resetsAt: string }
  | { kind: 'not_eligible' }
  | { kind: 'error'; message: string };

const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

export function ShortSuggestionsDrawer({ locale, channelId, videoId, canExtractShort, canTranscribe, defaultOpen = false }: Props) {
  const { t, lang } = useLanguage();
  const text = t.studio.shortSuggest;
  const [open, setOpen] = useState(defaultOpen);
  const [state, setState] = useState<ShortSuggestionsState | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [includeDismissed, setIncludeDismissed] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const failText = useCallback(
    (err: unknown, fallback: string): Notice => {
      if (err instanceof ShortSuggestionsRequestError) {
        if (err.code === 'shorts_suggest_quota') return { kind: 'quota', used: num(err.extra.usedMinutes), limit: num(err.extra.limitMinutes), resetsAt: String(err.extra.resetsAt ?? '') };
        if (err.code === 'not_eligible') return { kind: 'not_eligible' };
      }
      reportError(err, { shown: true, status: err instanceof ShortSuggestionsRequestError ? err.status : undefined, extra: { area: 'studio-short-suggestions', videoId } });
      return { kind: 'error', message: fallback };
    },
    [videoId],
  );

  // Opening (and Show dismissed) reads the latest run
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setLoading(true);
    getVideoShortSuggestions(channelId, videoId, includeDismissed, controller.signal)
      .then((next) => {
        setState(next);
        setNotice(null);
      })
      .catch((err) => {
        if (!controller.signal.aborted) setNotice(failText(err, text.loadFailed));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [open, channelId, videoId, includeDismissed, failText, text.loadFailed]);

  // A running analysis is read until it is ready or failed, only while the panel is open
  const activeRunId = state?.run && isShortSuggestionRunActive(state.run.status) ? state.run.id : null;
  useEffect(() => {
    if (!open || !activeRunId) return;
    const controller = new AbortController();
    const timer = setInterval(() => {
      getVideoShortSuggestions(channelId, videoId, includeDismissed, controller.signal)
        .then((next) => {
          if (!controller.signal.aborted) setState(next);
        })
        .catch((err) => {
          if (!controller.signal.aborted) logger.debug('[Studio short suggestions] Status read failed', { videoId, code: err instanceof ShortSuggestionsRequestError ? err.code : 'network' });
        });
    }, SUGGEST_POLL_MS);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, [open, activeRunId, channelId, videoId, includeDismissed]);

  const run = async (force: boolean) => {
    setBusy(true);
    setNotice(null);
    try {
      const out = await requestShortSuggestions(channelId, videoId, { force });
      if (!alive.current) return;
      if (out.state === 'needs_captions') {
        setNotice({ kind: 'needs_captions' });
        return;
      }
      // A stored answer comes with its suggestions; a new or joined run keeps the last ones shown until it is ready
      setState((current) => ({ run: out.run, suggestions: out.state === 'cached' ? out.suggestions : current?.suggestions ?? [] }));
    } catch (err) {
      if (alive.current) setNotice(failText(err, text.failed));
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  const dismiss = async (suggestion: ShortSuggestionView) => {
    setBusy(true);
    try {
      const updated = await dismissShortSuggestion(channelId, suggestion.id);
      if (!alive.current) return;
      setState((current) =>
        current && {
          ...current,
          suggestions: includeDismissed ? current.suggestions.map((s) => (s.id === updated.id ? updated : s)) : current.suggestions.filter((s) => s.id !== suggestion.id),
        },
      );
    } catch (err) {
      if (alive.current) setNotice(failText(err, text.actionFailed));
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  const goToSubtitles = () => {
    setOpen(false);
    // After the sheet closes (focus returns to the button), move to the editor's Subtitles section
    window.setTimeout(() => document.getElementById('video-edit-subtitles')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 0);
  };

  const runView = state?.run ?? null;
  const active = runView ? isShortSuggestionRunActive(runView.status) : false;
  const suggestions = state?.suggestions ?? [];
  const finished = runView && !active;
  const showEmpty = !loading && finished && runView.status === 'ready' && suggestions.length === 0 && !notice;

  return (
    <>
      <Button type="button" variant="outline" className="mb-4 me-4 min-h-11!" onClick={() => setOpen(true)} data-testid="studio-suggest-shorts-button">
        <Sparkles aria-hidden="true" className="h-4 w-4" />
        {text.button}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          showClose={false}
          data-slot="sheet-content"
          data-testid="short-suggestions-drawer"
          className="top-0 h-full max-h-none w-full max-w-full translate-x-0 translate-y-0 grid-cols-1 content-start gap-0 overflow-y-auto rounded-none border-s border-border bg-background p-0 sm:max-w-[420px] ltr:left-auto ltr:right-0 rtl:left-0 rtl:right-auto"
        >
          <header className="sticky top-0 z-10 flex items-start gap-2 border-b border-border bg-background px-4 py-3">
            <div className="min-w-0 flex-1">
              <DialogTitle className="text-lg font-semibold text-foreground">{text.heading}</DialogTitle>
              <DialogDescription className="text-sm text-muted-foreground">{text.intro}</DialogDescription>
              {finished && suggestions.length > 0 && (
                <p className="mt-1 text-sm text-muted-foreground" data-testid="short-suggestions-count">
                  {fillTemplate(lang, text.count, { count: suggestions.filter((s) => s.status !== 'dismissed').length })}
                </p>
              )}
            </div>
            <Button type="button" variant="ghost" className="h-11! w-11! shrink-0 p-0!" onClick={() => setOpen(false)} aria-label={text.close} data-testid="short-suggestions-close">
              <X aria-hidden="true" className="h-5 w-5" />
            </Button>
          </header>

          <div className="space-y-4 px-4 py-4">
            {loading && !state && <p role="status" className="text-sm text-muted-foreground">{text.loading}</p>}

            {notice?.kind === 'needs_captions' && (
              <div role="status" data-testid="short-suggestions-needs-captions" className="space-y-2 rounded-md border border-border bg-muted p-3 text-sm text-foreground">
                <p>{text.needsCaptions}</p>
                <p>{canTranscribe ? text.needsCaptionsTranscribe : text.needsCaptionsUpload}</p>
                <Button type="button" variant="outline" className="min-h-11!" onClick={goToSubtitles} data-testid="short-suggestions-go-subtitles">
                  {text.goToSubtitles}
                </Button>
              </div>
            )}
            {notice?.kind === 'quota' && (
              <p role="status" data-testid="short-suggestions-quota" className="rounded-md border border-border bg-muted p-3 text-sm text-foreground">
                {fillTemplate(lang, text.quota, {
                  used: formatInteger(lang, notice.used),
                  limit: formatInteger(lang, notice.limit),
                  date: notice.resetsAt ? formatDate(lang, notice.resetsAt, { dateStyle: 'long', timeZone: 'UTC' }) : '',
                })}
              </p>
            )}
            {notice?.kind === 'not_eligible' && (
              <p role="status" data-testid="short-suggestions-not-eligible" className="rounded-md border border-border bg-muted p-3 text-sm text-foreground">{text.notEligible}</p>
            )}
            {notice?.kind === 'error' && (
              <p role="alert" data-testid="short-suggestions-error" className="text-sm text-[var(--fanous-color-error-text)]">{notice.message}</p>
            )}

            {active && runView && (
              <div role="status" aria-live="polite" data-testid="short-suggestions-running" data-status={runView.status} className="space-y-2 rounded-md border border-border bg-muted p-3 text-sm text-foreground">
                <p>{text.status[runView.status as keyof typeof text.status]}</p>
                <span aria-hidden="true" className="block h-1 w-full overflow-hidden rounded-full bg-background">
                  <span className="block h-full w-1/3 animate-pulse rounded-full bg-primary" />
                </span>
              </div>
            )}

            {finished && runView.status === 'failed' && (
              <div role="alert" data-testid="short-suggestions-failed" className="space-y-2 rounded-md border border-border bg-muted p-3 text-sm text-foreground">
                <p>{text.failed}</p>
                <Button type="button" variant="outline" className="min-h-11!" disabled={busy} onClick={() => run(false)} data-testid="short-suggestions-retry">
                  {text.retry}
                </Button>
              </div>
            )}

            {!loading && state && !runView && notice?.kind !== 'needs_captions' && notice?.kind !== 'quota' && notice?.kind !== 'not_eligible' && (
              <Button type="button" className="min-h-11! w-full" disabled={busy} onClick={() => run(false)} data-testid="short-suggestions-find">
                <Sparkles aria-hidden="true" className="h-4 w-4" />
                {text.find}
              </Button>
            )}

            {showEmpty && <p role="status" data-testid="short-suggestions-empty" className="text-sm text-muted-foreground">{text.empty}</p>}

            {suggestions.length > 0 && (
              <ol className="space-y-3" data-testid="short-suggestions-list">
                {suggestions.map((suggestion) => (
                  <li key={suggestion.id}>
                    <ShortSuggestionCard locale={locale} channelId={channelId} suggestion={suggestion} canExtractShort={canExtractShort} onDismiss={dismiss} busy={busy} />
                  </li>
                ))}
              </ol>
            )}

            {finished && runView.status === 'ready' && (
              <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
                <Button type="button" variant="outline" className="min-h-11!" disabled={busy} onClick={() => run(true)} data-testid="short-suggestions-regenerate">
                  {text.regenerate}
                </Button>
                <Button type="button" variant="ghost" className="min-h-11!" onClick={() => setIncludeDismissed((v) => !v)} aria-pressed={includeDismissed} data-testid="short-suggestions-show-dismissed">
                  {includeDismissed ? text.hideDismissed : text.showDismissed}
                </Button>
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
