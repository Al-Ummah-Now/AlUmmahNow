'use client';

import { useEffect, useState } from 'react';
import { hasOnlyPlaceholderTitles, parseTitleSuggestion, TITLE_SUGGESTION_MAX, type TitleSuggestion } from '@al-ummah/shared-types';
import { applyCaptionTitle, captionTitleStatus, suggestCaptionTitle } from '@/lib/api/translate-client';
import { captionTitleText } from '@/lib/caption-title-text';
import { useLanguage } from '@/hooks/useLanguage';
import { inputClass, labelClass } from '@/components/bulkEdit/RenameFields';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';

interface Props {
  videoId?: string | undefined;
  title: string;
  localized?: { en?: string; ar?: string } | undefined;
  onAccept?: (titles: TitleSuggestion) => void;
  saveOnAccept?: boolean;
}

export function CaptionTitleSuggestion(props: Props) {
  if (!hasOnlyPlaceholderTitles(props.title, props.localized)) return null;
  return <CaptionTitleReview key={props.videoId ?? 'local'} {...props} />;
}

function CaptionTitleReview({ videoId, title, onAccept, saveOnAccept }: Props) {
  const { lang } = useLanguage();
  const text = captionTitleText(lang);
  const [ready, setReady] = useState<boolean | null>(null);
  const [pair, setPair] = useState<TitleSuggestion | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<keyof typeof text | null>(null);
  const [hidden, setHidden] = useState(false);

  useEffect(() => {
    if (!videoId) return;
    const id = videoId;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function check() {
      const result = await captionTitleStatus(id);
      if (stopped) return;
      if (result.ok) {
        setReady(result.data.ready);
        if (result.data.ready) return;
      } else if (result.status >= 400 && result.status < 500) {
        setHidden(true);
        return;
      }
      timer = setTimeout(check, 15_000);
    }
    void check();
    return () => { stopped = true; clearTimeout(timer); };
  }, [videoId]);

  if (hidden) return null;
  if (!videoId || ready !== true) {
    return (
      <Card glass="lite" className="rounded-lg border border-border p-4 text-sm text-muted-foreground" data-testid="caption-title-waiting">
        <p>{text.waiting}</p>
      </Card>
    );
  }

  async function suggest() {
    if (!videoId || busy) return;
    setBusy(true);
    setMessage(null);
    const answer = await suggestCaptionTitle(videoId);
    if (answer.ok) setPair(answer.data);
    else setMessage(answer.error === 'captions_unavailable' ? 'noSpeech' : answer.status === 429 ? 'limit' : answer.error === 'title_changed' ? 'changed' : 'failed');
    setBusy(false);
  }

  async function accept() {
    const titles = parseTitleSuggestion(pair);
    if (!titles || busy) return;
    if (saveOnAccept && videoId) {
      setBusy(true);
      const answer = await applyCaptionTitle(videoId, title, titles);
      setBusy(false);
      if (!answer.ok) {
        setMessage(answer.error === 'title_changed' ? 'changed' : 'failure');
        return;
      }
    }
    onAccept?.(titles);
  }

  return (
    <Card glass="lite" role="region" data-testid="caption-title-review" className="space-y-3 rounded-lg border border-border p-4 text-sm" aria-label={text.suggest}>
      <p className="font-semibold">{text.ready}</p>
      {!pair ? (
        <Button type="button" variant="outline" onClick={() => void suggest()} disabled={busy} className="h-auto min-h-11 max-w-full whitespace-normal">
          {busy ? text.loading : text.suggest}
        </Button>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            {(['ar', 'en'] as const).map((language) => (
              <label key={language} className={`min-w-0 ${labelClass}`}>
                {text[language]}
                <input className={inputClass}
                  lang={language} dir={language === 'ar' ? 'rtl' : 'ltr'} value={pair[language]} maxLength={TITLE_SUGGESTION_MAX}
                  onChange={(event) => setPair({ ...pair, [language]: event.target.value })} />
              </label>
            ))}
          </div>
          <Button type="button" onClick={() => void accept()} disabled={busy || !parseTitleSuggestion(pair)} className="min-h-11">{text.accept}</Button>
        </>
      )}
      {message && <p role="status" className="text-muted-foreground">{text[message]}</p>}
    </Card>
  );
}
