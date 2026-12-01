'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { hasOnlyPlaceholderTitles, parseCaptionTitleReviewPair, parseTitleSuggestion, TITLE_SUGGESTION_MAX, type CaptionTitleReviewPair, type CaptionTitleStatus, type TitleSuggestion } from '@al-ummah/shared-types';
import { applyCaptionTitle, captionTitleStatus, dismissCaptionTitle, suggestCaptionTitle } from '@/lib/api/translate-client';
import { captionTitleText } from '@/lib/caption-title-text';
import { useLanguage } from '@/hooks/useLanguage';
import { inputClass, labelClass } from '@/components/bulkEdit/RenameFields';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';

type Props = {
  videoId?: string | undefined;
  title: string;
  localized?: { en?: string; ar?: string } | undefined;
  initialStatus?: CaptionTitleStatus;
  onReviewChange?: (ready: boolean) => void;
  renderFields?: (suggestion: CaptionTitleReviewPair | null) => ReactNode;
} & (
  | { saveOnAccept: true; onAccept?: (titles: TitleSuggestion) => void }
  | { saveOnAccept?: false; onAccept?: (titles: CaptionTitleReviewPair) => void }
);

export function CaptionTitleSuggestion(props: Props) {
  return <CaptionTitleReview key={props.videoId ?? 'local'} {...props} />;
}

function CaptionTitleReview(props: Props) {
  const { videoId, title, localized, saveOnAccept, initialStatus, onReviewChange, renderFields } = props;
  const eligible = hasOnlyPlaceholderTitles(title, localized);
  const { lang } = useLanguage();
  const text = captionTitleText(lang);
  const [ready, setReady] = useState<boolean | null>(initialStatus?.ready ?? null);
  const [pair, setPair] = useState<CaptionTitleReviewPair | null>(initialStatus?.suggestion ?? null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<keyof typeof text | null>(null);
  const [hidden, setHidden] = useState(initialStatus?.dismissed === true);

  useEffect(() => {
    if (!eligible || !videoId || initialStatus?.ready || initialStatus?.dismissed) return;
    const id = videoId;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function check() {
      const result = await captionTitleStatus(id);
      if (stopped) return;
      if (result.ok) {
        setReady(result.data.ready);
        setPair(result.data.suggestion ?? null);
        if (result.data.dismissed) setHidden(true);
        if (result.data.ready || result.data.dismissed) return;
      } else if (result.status >= 400 && result.status < 500) {
        setHidden(true);
        return;
      }
      timer = setTimeout(check, 15_000);
    }
    void check();
    return () => { stopped = true; clearTimeout(timer); };
  }, [videoId, eligible, initialStatus]);

  async function suggest() {
    if (!videoId || busy) return;
    setBusy(true);
    setMessage(null);
    const answer = await suggestCaptionTitle(videoId);
    if (answer.ok) {
      setPair(answer.data);
      onReviewChange?.(true);
    } else if (answer.error === 'title_suggestion_dismissed') {
      setHidden(true);
      onReviewChange?.(false);
    } else setMessage(answer.error === 'captions_unavailable' ? 'noSpeech' : answer.status === 429 ? 'limit' : answer.error === 'title_changed' ? 'changed' : 'failed');
    setBusy(false);
  }

  async function dismiss() {
    if (!videoId || busy) return;
    setBusy(true);
    setMessage(null);
    const answer = await dismissCaptionTitle(videoId);
    setBusy(false);
    if (answer.ok) {
      setHidden(true);
      setPair(null);
      onReviewChange?.(false);
    } else {
      setMessage(answer.error === 'title_changed' ? 'changed' : 'dismissFailed');
    }
  }

  async function accept() {
    const titles = parseCaptionTitleReviewPair(pair);
    if (!eligible || !titles || busy) return;
    if (props.saveOnAccept) {
      const complete = parseTitleSuggestion(titles);
      if (!complete) return;
      if (videoId) {
        setBusy(true);
        const answer = await applyCaptionTitle(videoId, title, complete);
        setBusy(false);
        if (!answer.ok) {
          setMessage(answer.error === 'title_changed' ? 'changed' : 'failure');
          return;
        }
      }
      props.onAccept?.(complete);
    } else {
      props.onAccept?.(titles);
    }
  }

  const showReview = eligible && !hidden;
  return (
    <>
      {renderFields?.(showReview ? pair : null)}
      {showReview && (!videoId || ready === false) && (
        <Card glass="lite" className="rounded-lg border border-border p-4 text-sm text-muted-foreground" data-testid="caption-title-waiting">
          <p>{text.waiting}</p>
        </Card>
      )}
      {showReview && videoId && ready === true && (
        <div role="region" data-testid="caption-title-review" className="space-y-3 text-sm" aria-label={text.suggested}>
          {!pair ? (
            <Button type="button" variant="outline" onClick={() => void suggest()} disabled={busy} className="h-auto min-h-11 max-w-full whitespace-normal">
              {busy ? text.loading : text.suggest}
            </Button>
          ) : (
            <>
              {!renderFields && (
                <div className="grid gap-3 sm:grid-cols-2">
                  {(['en', 'ar'] as const).map((language) => (
                    <label key={language} className={`min-w-0 ${labelClass}`}>
                      {text[language]}
                      <input className={inputClass}
                        lang={language} dir={language === 'ar' ? 'rtl' : 'ltr'} value={pair[language] ?? ''} maxLength={TITLE_SUGGESTION_MAX}
                        onChange={(event) => setPair({ ...pair, [language]: event.target.value })} />
                    </label>
                  ))}
                </div>
              )}
              <div className="flex flex-wrap gap-2">
                <Button type="button" variant="outline" onClick={() => void accept()} disabled={busy || !(saveOnAccept ? parseTitleSuggestion(pair) : parseCaptionTitleReviewPair(pair))} className="min-h-11">{text.accept}</Button>
                <Button type="button" variant="ghost" onClick={() => void dismiss()} disabled={busy} className="min-h-11">{text.dismiss}</Button>
              </div>
            </>
          )}
          {message && <p role="status" className="text-muted-foreground">{text[message]}</p>}
        </div>
      )}
    </>
  );
}
