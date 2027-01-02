'use client';

/**
 * "Report this ad" (docs/features/ads.md §Report this ad): in a dialog from the card, and as the page the apps open (/[locale]/report?type=ad).
 * It is sent without the account, also by someone who is signed in: nothing about the person is kept.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { EyeOff } from 'lucide-react';
import { AD_LANGUAGES, AD_REPORT_NOTE_MAX, AD_REPORT_REASON_LABELS, AD_REPORT_REASONS, type AdLanguage, type AdReportReason, type AdSurface } from '@al-ummah/shared-types';
import Link from '@/components/common/AppLink';
import { MAIN_CONTENT_ID } from '@/components/SkipLinks';
import { useHumanCheck } from '@/hooks/useHumanCheck';
import { useLanguage } from '@/hooks/useLanguage';
import { adReportText } from '@/lib/ads/report-text';
import { sendGuestReport, type GuestSendError } from '@/lib/report/send-guest';

interface Props {
  id: string;
  surface: AdSurface | null;
  lang: AdLanguage;
}

/**
 * `done`: what stands beside the thanks once it is sent. `onSending`: true while an answer is awaited, when it must stay
 * open or nobody learns what became of the report; false while a person is asked to confirm that they are one.
 */
export function AdReportForm({ id, surface, lang, onCancel, onSending, done }: Props & { onCancel?: () => void; onSending?: (sending: boolean) => void; done: React.ReactNode }) {
  const t = adReportText(lang);
  const { ensureHuman } = useHumanCheck();
  const ids = useId();
  const [reason, setReason] = useState<AdReportReason | null>(null);
  const [note, setNote] = useState('');
  const [problem, setProblem] = useState<'reason' | 'note' | GuestSendError | null>(null);
  const [state, setState] = useState<'idle' | 'sending' | 'sent'>('idle');
  const [website, setWebsite] = useState('');
  const thanks = useRef<HTMLParagraphElement>(null);
  const open = useRef<AbortController | null>(null);

  // Closed: nothing is sent any more
  useEffect(() => {
    const here = new AbortController();
    open.current = here;
    return () => here.abort();
  }, []);

  useEffect(() => {
    // The button that had the focus is gone
    if (state === 'sent') thanks.current?.focus();
  }, [state]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (state === 'sending') return;
    if (!reason) return setProblem('reason');
    const details = reason === 'other' ? note.trim() : '';
    if (reason === 'other' && !details) return setProblem('note');
    setProblem(null);
    setState('sending');
    onSending?.(true);
    const error = await sendGuestReport(
      { entityType: 'ad', entityId: id, reason, details, website, ...(surface ? { surface } : {}) },
      async (kind, siteKey) => {
        onSending?.(false);
        const human = await ensureHuman(kind, siteKey);
        if (!open.current?.signal.aborted) onSending?.(true);
        return human;
      },
      open.current?.signal,
    );
    if (open.current?.signal.aborted) return;
    onSending?.(false);
    setProblem(error);
    setState(error ? 'idle' : 'sent');
  }

  if (state === 'sent') {
    return (
      <div className="hc-report" data-testid="ad-report-sent">
        <p ref={thanks} tabIndex={-1} role="status">{t.sent}</p>
        <div className="hc-report-actions">{done}</div>
      </div>
    );
  }
  return (
    <form className="hc-report" noValidate onSubmit={(e) => void submit(e)} aria-busy={state === 'sending'} data-testid="ad-report-form">
      <fieldset aria-describedby={problem ? `${ids}-problem` : undefined}>
        <legend>{t.question}</legend>
        {AD_REPORT_REASONS.map((value) => (
          <label key={value}>
            <input type="radio" name={`${ids}-reason`} value={value} checked={reason === value} onChange={() => { setReason(value); setProblem(null); }} data-testid={`ad-report-${value}`} />
            <span>{AD_REPORT_REASON_LABELS[value][lang]}</span>
          </label>
        ))}
      </fieldset>
      {reason === 'other' && (
        <label className="hc-report-note">
          <span>{t.note}</span>
          <textarea rows={3} dir="auto" maxLength={AD_REPORT_NOTE_MAX} value={note} onChange={(e) => setNote(e.target.value)} required aria-invalid={problem === 'note' || undefined} data-testid="ad-report-note" />
        </label>
      )}
      {/* People never see it; a program that fills in every field does */}
      <div className="hc-hp" aria-hidden="true">
        <label htmlFor={`${ids}-website`}>{t.trap}</label>
        <input id={`${ids}-website`} name="website" tabIndex={-1} autoComplete="off" value={website} onChange={(e) => setWebsite(e.target.value)} data-testid="ad-report-website" />
      </div>
      <p className="hc-report-kept">{t.kept}</p>
      {problem && <p className="hc-report-problem" id={`${ids}-problem`} role="alert" data-testid="ad-report-problem">{t.problems[problem]}</p>}
      <div className="hc-report-actions">
        <button type="submit" className="b b-primary" aria-disabled={state === 'sending'} data-testid="ad-report-send">{state === 'sending' ? t.sending : t.send}</button>
        {onCancel && <button type="button" className="b b-ghost" aria-disabled={state === 'sending'} onClick={onCancel} data-testid="ad-report-cancel">{t.cancel}</button>}
      </div>
    </form>
  );
}

/** In the card's dialog: after the thanks the ad can be hidden too. */
export function AdReportInDialog({ onClose, onHide, hideLabel, ...ad }: Props & { onClose: () => void; onSending: (sending: boolean) => void; onHide: () => void; hideLabel: string }) {
  return (
    <AdReportForm
      {...ad}
      onCancel={onClose}
      done={
        <>
          <button type="button" className="b b-secondary" onClick={onHide} data-testid="ad-report-hide"><EyeOff aria-hidden="true" />{hideLabel}</button>
          <button type="button" className="b b-ghost" onClick={onClose}>{adReportText(ad.lang).close}</button>
        </>
      }
    />
  );
}

export function AdReportPage({ id, surface }: { id: string; surface: AdSurface | null }) {
  const current = useLanguage().lang;
  const lang: AdLanguage = (AD_LANGUAGES as readonly string[]).includes(current) ? (current as AdLanguage) : 'en';
  const t = adReportText(lang);
  return (
    <main id={MAIN_CONTENT_ID} className="ct" dir={lang === 'ar' ? 'rtl' : 'ltr'} data-testid="ad-report-page">
      <section className="ct-card pb-glass hc-report-page">
        <h1 className="ct-title">{t.title}</h1>
        <AdReportForm id={id} surface={surface} lang={lang} done={<Link className="b b-secondary" href={`/${lang}`}>{t.home}</Link>} />
      </section>
    </main>
  );
}
