'use client';

import { useEffect, useState } from 'react';
import { hasOnlyPlaceholderTitles, parseTitleSuggestion, TITLE_SUGGESTION_MAX, type TitleSuggestion } from '@al-ummah/shared-types';
import { applyCaptionTitle, captionTitleStatus, suggestCaptionTitle } from '@/lib/api/translate-client';
import { captionTitleText } from '@/lib/caption-title-text';
import { useLanguage } from '@/hooks/useLanguage';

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
  if (!videoId || ready !== true) return <p className="text-sm text-muted-foreground" data-testid="caption-title-waiting">{text.waiting}</p>;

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
    <section data-testid="caption-title-review" className="space-y-3 rounded-lg border border-border bg-card p-4 text-sm text-foreground" aria-label={text.suggest}>
      <p className="font-semibold">{text.ready}</p>
      {!pair ? (
        <button type="button" onClick={() => void suggest()} disabled={busy} className="min-h-9 rounded-md border border-border px-3 hover:bg-muted disabled:opacity-60">
          {busy ? text.loading : text.suggest}
        </button>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            {(['ar', 'en'] as const).map((language) => (
              <label key={language} className="grid gap-1 font-medium">
                {text[language]}
                <input className="w-full rounded-md border border-border bg-background px-3 py-2 font-normal"
                  lang={language} dir={language === 'ar' ? 'rtl' : 'ltr'} value={pair[language]} maxLength={TITLE_SUGGESTION_MAX}
                  onChange={(event) => setPair({ ...pair, [language]: event.target.value })} />
              </label>
            ))}
          </div>
          <button type="button" onClick={() => void accept()} disabled={busy || !parseTitleSuggestion(pair)}
            className="min-h-9 rounded-md bg-primary px-3 font-semibold text-primary-foreground disabled:opacity-60">{text.accept}</button>
        </>
      )}
      {message && <p role="status" className="text-muted-foreground">{text[message]}</p>}
    </section>
  );
}
