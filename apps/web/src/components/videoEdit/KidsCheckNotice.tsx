'use client';

/**
 * Under a video's category while that category is for kids: being checked, waiting for a person, or why the kids
 * category does not show it.
 * Nothing when it is shown, or when the category is not for kids.
 */
import { useEffect, useId, useState } from 'react';
import { fillTemplate, formatClock, type CreatorKidsCheck } from '@al-ummah/shared-types';
import { Button } from '@/components/ui/button';
import { useLanguage } from '@/hooks/useLanguage';
import { askKidsCheckAgain, getKidsCheck } from '@/lib/api/kids-check-client';
import { reportError } from '@/lib/errors/reporter';

export function KidsCheckNotice({ videoId, channelId, savedCount = 0, first }: { videoId: string; channelId: string; savedCount?: number; /** Read with the page */ first?: CreatorKidsCheck }) {
  const { t, lang } = useLanguage();
  const text = t.studio.videos.kidsCheck;
  const reasonsId = useId();
  const [check, setCheck] = useState<CreatorKidsCheck | null>(first ?? null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let current = true;
    void getKidsCheck(videoId, channelId).then((next) => {
      if (!current) return;
      setCheck(next);
      setFailed(false);
    });
    return () => { current = false; };
  }, [videoId, channelId, savedCount]);

  if (!check?.kidsCategory || check.state === 'none' || check.state === 'shown') return null;

  const ask = async () => {
    setBusy(true);
    setFailed(false);
    const { check: next, status } = await askKidsCheckAgain(videoId, channelId);
    // 409: it changed since this page was opened, so show what it is now
    const now = next ?? (status === 409 ? await getKidsCheck(videoId, channelId) : null);
    if (now) {
      setCheck(now);
    } else {
      setFailed(true);
      reportError(new Error('Another look at a kids video was not asked for'), { shown: true, status, extra: { videoId, action: 'kids_check_ask' } });
    }
    setBusy(false);
  };

  const notShown = check.state === 'not_shown';
  const [title, body] = {
    checking: [text.checking, text.checkingBody],
    with_person: [text.withPerson, text.withPersonBody],
    not_shown: [text.notShown, text.notShownBody],
  }[check.state];
  return (
    <div className="border-s-2 border-border ps-3 text-sm" role="status" data-testid="video-edit-kids-check" data-state={check.state}>
      <p className="font-medium text-foreground">{title}</p>
      <p className="mt-1 text-muted-foreground">{body}</p>
      {notShown && check.reasons.length > 0 && (
        <>
          <p id={reasonsId} className="mt-3 text-xs font-medium text-muted-foreground">{text.reasons}</p>
          <ul aria-labelledby={reasonsId} className="mt-1 space-y-1.5">
            {check.reasons.map((reason, index) => (
              <li key={`${reason.code}-${index}`} data-testid="video-edit-kids-reason" data-code={reason.code}>
                <span className="text-foreground">{lang === 'ar' ? reason.text.ar : reason.text.en}</span>
                {/* A real space: without one an Arabic last letter is drawn joined to the next word. */}
                {' '}
                {reason.at !== undefined && <span className="whitespace-nowrap text-muted-foreground">{fillTemplate(lang, text.at, { time: formatClock(lang, reason.at) })}</span>}
                {reason.quote && <span className="block break-words text-muted-foreground">{lang === 'ar' ? '«' : '“'}<bdi>{reason.quote}</bdi>{lang === 'ar' ? '»' : '”'}</span>}
              </li>
            ))}
          </ul>
        </>
      )}
      {check.asked && <p className="mt-3 text-foreground" data-testid="video-edit-kids-asked">{text.asked}</p>}
      {check.canAskAgain && (
        <Button type="button" variant="outline" size="sm" className="mt-3" disabled={busy} onClick={() => void ask()} data-testid="video-edit-kids-ask">
          {busy ? text.asking : text.ask}
        </Button>
      )}
      {failed && <p role="alert" className="mt-2 text-destructive" data-testid="video-edit-kids-ask-failed">{text.askFailed}</p>}
    </div>
  );
}
