/**
 * One checked item, the answer first: why it was marked, what happened to it, the text, who wrote it and where, and
 * (in `children`) what to do now. The scores, models and ids are at the end, closed.
 */
import type { ReactNode } from 'react';
import Link from '@/components/AppLink';
import { UserName } from '@/components/audit/UserName';
import { fillNodes } from '@/components/audit/fill';
import { HelpCard } from '@/components/help/HelpCard';
import { LocalTime } from '@/components/LocalTime';
import { hrefFor } from '@/components/search/autocomplete-model';
import { cardClass, linkClass } from '@/components/ui';
import type { Locale } from '@/i18n/config';
import { translateDynamic, type Translator } from '@/i18n/translate';
import type { AiSignalDetail } from '@/lib/api/types';
import { handledText, outcomeText, reasonText, sureness, whereText } from '@/lib/moderation/results';
import { madeOnEarlier, quoted, writtenField, type AiEvidence } from '@/lib/moderation/evidence';
import { CheckSaid, EarlierText, Marked, QuotedText } from '@/components/moderation/Evidence';
import { formatFixed, formatPercent } from '@al-ummah/shared-types';

export function SignalView({ detail, t, locale, children }: { detail: AiSignalDetail; t: Translator; locale: Locale; children: ReactNode }) {
  const { signal: s, content, item } = detail;
  const scores = Object.entries(s.categories).sort((a, b) => b[1] - a[1]);
  const passed = s.decision === 'none';
  const skipped = s.decision === 'skipped';
  const answeredBefore = passed && !!s.answered_by_signal;
  const reason = answeredBefore ? t('ai.answeredBefore') : passed ? t('ai.detail.passed') : skipped ? t('ai.detail.not_checked') : (reasonText(t, { state: 'waiting', category: s.top_category, answeredBefore: false }) ?? t('ai.detail.unknown'));
  // The row's outcome is what was recorded; whether the text shows right now is read from the item itself
  const outcome = item ? outcomeText(t, item) : translateDynamic(t, 'aiDecision', s.decision);
  const handled = item ? handledText(t, item) : null;
  const found: AiEvidence = item ?? {};
  const field = writtenField(found.field);
  const now = content?.available ? content.text : null;
  const earlier = madeOnEarlier(found.checkedText, now);
  // The flag's own text: what it was made on when that changed or is gone, otherwise what is there now
  const own = earlier || !now ? (found.checkedText ?? null) : now;
  const quotedIn = own ? quoted(own, found.quote) : null;
  const words = (text: string, testId: string, marked: ReactNode = text) => <blockquote className="whitespace-pre-wrap break-words rounded border border-border bg-surface-2 p-4 text-lg text-fg" dir="auto" data-help-exempt="the quoted text; the card has its own help" data-testid={testId}>{marked}</blockquote>;
  const row = (label: string, value: ReactNode, testId: string) => (
    <div className="flex flex-col gap-0.5 sm:flex-row sm:gap-4">
      <dt className="text-fg-muted sm:w-36 sm:shrink-0">{label}</dt>
      <dd className="min-w-0 break-words text-fg" data-testid={testId}>{value}</dd>
    </div>
  );

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
      <div className="space-y-6 lg:col-span-2">
        <HelpCard help="moderation.ai-signal" className={cardClass} data-testid="ai-signal">
          <h1 className="text-2xl font-bold text-fg" data-testid="ai-signal-reason">{reason}</h1>
          <p className="mt-1 text-lg text-fg" data-testid="ai-signal-outcome" data-state={item?.state}>{outcome}</p>
          {answeredBefore && <p className="mt-1"><Link href={`/moderation/ai/${encodeURIComponent(s.answered_by_signal!)}`} className={`${linkClass} underline`} data-testid="ai-answered-link">{t('ai.answeredBeforeLink')}</Link></p>}

          <div className="mt-5 mb-2 flex flex-wrap items-center gap-x-3 gap-y-1">
            <h2 className="font-semibold text-fg">{t(earlier ? 'ai.madeOnText' : 'ai.originalText')}</h2>
            {field && <span className="text-sm text-fg-muted" data-testid="ai-signal-field">{t(`review.flags.field.${field}`)}</span>}
            {earlier && <EarlierText t={t} testId="ai-signal-earlier" />}
          </div>
          {!now && <p className="mb-2 text-fg-muted">{t('ai.contentUnavailable')}</p>}
          {own && words(own, earlier || !now ? 'ai-made-on' : 'ai-original', quotedIn ? <QuotedText words={quotedIn} testId="ai-signal-quote" /> : own)}
          {found.quote && !quotedIn && <p className="mt-2 break-words text-lg" dir="auto"><Marked testId="ai-signal-quote">{found.quote}</Marked></p>}
          {found.rationale && <CheckSaid sentence={found.rationale} t={t} locale={locale} className="mt-2" testId="ai-signal-said" />}
          {earlier && now && (
            <>
              <h2 className="mt-4 mb-2 font-semibold text-fg">{t('ai.textNow')}</h2>
              {words(now, 'ai-original')}
            </>
          )}
          {content?.canHide && content.available && (
            <p className="mt-2 text-sm text-fg-muted" data-testid="ai-visibility" data-hidden={String(content.hidden)}>{t(content.hidden ? 'ai.hiddenNow' : 'ai.visibleNow')}</p>
          )}
          {s.translation && (
            <>
              <h2 className="mt-4 mb-2 font-semibold text-fg">{t('ai.translation')}</h2>
              <p className="whitespace-pre-wrap break-words rounded border border-border bg-surface-2 p-4 text-fg" dir="ltr" lang="en" data-testid="ai-translation" data-help-exempt="the translated text; the card has its own help">{s.translation}</p>
            </>
          )}

          <dl className="mt-5 space-y-3">
            {row(t('ai.detail.who'), s.author_id ? <UserName id={s.author_id} showEmail={false} testId="ai-signal-author" /> : item?.author?.name ? <bdi>{item.author.name}</bdi> : t('ai.unknownPerson'), 'ai-signal-who')}
            {row(t('ai.detail.where'), (
              <>
                {whereText(t, s)}
                {item?.place && <>{': '}{item.place.name ? <Link href={hrefFor(item.place.link)} className={linkClass}><bdi>{item.place.name}</bdi></Link> : t('ai.unknownPlace')}</>}
                {item?.link && item.link.id !== item.place?.link.id && <span className="block"><Link href={hrefFor(item.link)} className={linkClass}>{t('ai.row.view')}</Link></span>}
              </>
            ), 'ai-signal-where')}
            {!passed && !skipped && s.top_score !== null && row(t('ai.columns.sure'), `${t(sureness(s.top_score))} (${formatPercent(locale, s.top_score)})`, 'ai-signal-sure')}
            {row(t('ai.detail.happened'), <>{outcome}{handled && <span className="block text-fg-muted">{handled}{item?.handled && <>{t('common.sep')}<LocalTime value={item.handled.at} withTime /></>}</span>}</>, 'ai-signal-happened')}
            {row(t('ai.detail.when'), <LocalTime value={s.created_at} withTime />, 'ai-signal-when')}
          </dl>
          {s.surface === 'video_metadata' && (
            <p className="mt-4 rounded border border-border bg-surface-2 p-3 text-fg" data-testid="ai-title-only" data-help-exempt="a note that says where the rest is checked">
              {fillNodes(t('ai.detail.titleHint'), { link: <Link href="/moderation/review" className={`${linkClass} underline`}>{t('review.title')}</Link> })}
            </p>
          )}
        </HelpCard>

        <HelpCard help="moderation.ai-audit" className={cardClass} data-testid="ai-audit">
          <h2 className="mb-3 font-semibold text-fg">{t('ai.auditTrail')}</h2>
          {detail.actions.length === 0 ? (
            <p className="text-fg-muted">{t('ai.noAudit')}</p>
          ) : (
            <ol className="space-y-3">
              {detail.actions.map((a) => (
                <li key={a.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-1" data-testid="ai-audit-row">
                  <span className="font-medium text-fg">{translateDynamic(t, 'ai.did', a.action)}</span>
                  <span className="text-fg">{fillNodes(t('ai.didBy'), { who: a.actor_type === 'ai' ? t('ai.actorAi') : a.actor_id ? <UserName id={a.actor_id} showEmail={false} /> : t('ai.unknownPerson') })}</span>
                  <LocalTime value={a.created_at} withTime className="text-sm text-fg-muted" />
                  {a.reason && <span className="basis-full text-fg-muted" dir="auto">{a.reason}</span>}
                </li>
              ))}
            </ol>
          )}
        </HelpCard>

        <details className="rounded-lg border border-border bg-surface p-4" data-testid="ai-technical" data-help-exempt="a closed list of names and numbers for a technical question">
          <summary className="cursor-pointer rounded font-semibold text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-focus">{t('ai.detail.technical')}</summary>
          <dl className="mt-4 space-y-3 text-sm">
            {row(t('ai.scores'), scores.length === 0 ? t('ai.noScores') : (
              <ul className="space-y-1" data-testid="ai-scores">
                {scores.map(([category, score]) => <li key={category} className="flex justify-between gap-4"><span>{translateDynamic(t, 'aiCategory', category)}</span><span>{formatFixed(locale, score, 2)}</span></li>)}
              </ul>
            ), 'ai-tech-scores')}
            {row(t('ai.colLanguage'), s.language ? translateDynamic(t, 'aiLanguage', s.language) : '—', 'ai-tech-language')}
            {row(t('ai.model'), <span className="break-all font-mono" dir="ltr">{s.models ?? '—'}</span>, 'ai-tech-models')}
            {row(t('ai.promptVersion'), <span className="font-mono" dir="ltr">{s.prompt_version ?? '—'}</span>, 'ai-tech-prompt')}
            {row(t('ai.subject'), <span className="break-all font-mono" dir="ltr">{s.subject_type}:{s.subject_id}</span>, 'ai-tech-subject')}
          </dl>
        </details>
      </div>
      {children}
    </div>
  );
}
