'use client';

/**
 * One suggested Short (wiki AUN-SHORTS-SUGGEST §9.2): title in the interface language with the
 * other underneath, time range and length, score (number and bar, never colour alone), reason,
 * hook quote, audio signals, and its actions. Shared by the per-video panel and the channel board.
 */
import Link from '@/components/common/AppLink';
import { fillTemplate, formatClock, formatInteger, type ShortSuggestionView } from '@al-ummah/shared-types';
import { Button } from '@/components/ui/button';
import { useLanguage } from '@/hooks/useLanguage';
import { extractShortHref, suggestionTitle } from '@/lib/studio/short-suggestions-client';

interface Props {
  locale: string;
  channelId: string;
  suggestion: ShortSuggestionView;
  canExtractShort: boolean;
  onDismiss?: (suggestion: ShortSuggestionView) => void;
  busy?: boolean;
  /** Board: a checkbox to pick it for Dismiss selected */
  selected?: boolean;
  onSelect?: (suggestion: ShortSuggestionView, selected: boolean) => void;
  /** Board: a link to the source video's editor */
  showOpenVideo?: boolean;
}

export function ShortSuggestionCard({ locale, channelId, suggestion: s, canExtractShort, onDismiss, busy = false, selected, onSelect, showOpenVideo = false }: Props) {
  const { t, lang } = useLanguage();
  const text = t.studio.shortSuggest;
  const title = suggestionTitle(s, lang);
  const other = lang === 'ar' ? s.titleEn : s.titleAr;
  const videos = `/${locale}/studio/${encodeURIComponent(channelId)}/content/videos`;
  const signals = [...new Set(s.audioSignals.map((signal) => signal.kind))];
  const score = Math.max(0, Math.min(100, s.score));

  return (
    <article data-testid="short-suggestion-card" data-id={s.id} data-status={s.status} className="space-y-3 rounded-lg border border-border bg-card p-4 text-card-foreground">
      <div className="flex items-start gap-3">
        {onSelect && (
          <input
            type="checkbox"
            checked={selected === true}
            onChange={(event) => onSelect(s, event.target.checked)}
            aria-label={fillTemplate(lang, text.card.select, { title })}
            data-testid="short-suggestion-select"
            className="mt-1 h-5 w-5 shrink-0"
          />
        )}
        <div className="min-w-0 flex-1 space-y-1">
          <h3 className="text-base font-semibold text-foreground" data-testid="short-suggestion-title">{title}</h3>
          {other && other !== title && <p className="own-dir text-sm text-muted-foreground" lang={lang === 'ar' ? 'en' : 'ar'} dir="auto">{other}</p>}
        </div>
        <div className="shrink-0 text-end" data-testid="short-suggestion-score">
          <span className="block text-lg font-semibold text-foreground" aria-label={fillTemplate(lang, text.card.score, { score: formatInteger(lang, score) })}>
            {formatInteger(lang, score)}
          </span>
          <span aria-hidden="true" className="mt-1 block h-1.5 w-12 overflow-hidden rounded-full bg-muted">
            <span className="block h-full rounded-full bg-primary" style={{ width: `${score}%` }} />
          </span>
        </div>
      </div>

      <p className="flex flex-wrap gap-x-3 gap-y-1 text-sm text-muted-foreground">
        <span data-testid="short-suggestion-range" dir="ltr">{fillTemplate(lang, text.card.range, { start: formatClock(lang, s.startSec), end: formatClock(lang, s.endSec) })}</span>
        <span data-testid="short-suggestion-length">{fillTemplate(lang, text.card.length, { length: formatClock(lang, s.durationSec) })}</span>
      </p>

      {s.reason && <p className="text-sm text-foreground">{s.reason}</p>}
      {s.hookQuote && (
        <blockquote className="border-s-2 border-border ps-3 text-sm italic text-muted-foreground" dir="auto" data-testid="short-suggestion-hook">
          {s.hookQuote}
        </blockquote>
      )}

      {signals.length > 0 && (
        <ul className="flex flex-wrap gap-2" data-testid="short-suggestion-signals">
          {signals.map((kind) => (
            <li key={kind} data-signal={kind} className="rounded-full border border-border bg-muted px-2.5 py-0.5 text-xs text-foreground">
              {text.card.signals[kind]}
            </li>
          ))}
        </ul>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {s.status === 'extracted' && s.extractedVideoId ? (
          <Link href={`${videos}/${encodeURIComponent(s.extractedVideoId)}/edit`} data-testid="short-suggestion-extracted" className="inline-flex min-h-11 items-center text-sm font-medium text-foreground underline-offset-4 hover:underline">
            {text.card.extracted}
          </Link>
        ) : (
          canExtractShort && (
            <Link
              href={extractShortHref({ locale, channelId, videoId: s.videoId, suggestion: s, lang })}
              data-testid="short-suggestion-extract"
              className="inline-flex min-h-11 items-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90"
            >
              {text.card.extract}
            </Link>
          )
        )}
        {s.status === 'new' && onDismiss && (
          <Button type="button" variant="ghost" className="min-h-11!" disabled={busy} onClick={() => onDismiss(s)} data-testid="short-suggestion-dismiss">
            {text.card.dismiss}
          </Button>
        )}
        {s.status === 'dismissed' && <span className="text-sm text-muted-foreground">{text.card.dismissed}</span>}
        {showOpenVideo && (
          <Link href={`${videos}/${encodeURIComponent(s.videoId)}/edit?suggestShorts=1`} data-testid="short-suggestion-open-video" className="inline-flex min-h-11 items-center text-sm text-muted-foreground hover:text-foreground">
            {text.card.openVideo}
          </Link>
        )}
      </div>
    </article>
  );
}
