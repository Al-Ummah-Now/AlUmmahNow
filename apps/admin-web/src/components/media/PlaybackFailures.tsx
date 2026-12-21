/**
 * Playback failures of one video (owner 2026-12-20: "always record the request and response"; "we
 * need to know which is which"): who saw them (real viewers against bots and crawlers) and, per
 * attempt, the request the player made and what the CDN answered. The Errors item shows the split
 * and the latest attempt; the full history (newest 20, last 30 days) is its own page
 * (/media/playback-failures/<videoId>), per the inline-logs rule.
 *
 * Everything here was redacted by api-videos before it was stored: the signed part of an address is
 * "[signed, expires …]", and there are no IPs, cookies or Authorization headers.
 */
import Link from '@/components/AppLink';
import { LocalTime } from '@/components/LocalTime';
import { formatNumber, translateDynamic, type Translator } from '@/i18n/translate';
import type { Locale } from '@/i18n/config';
import { linkClass } from '@/components/ui';
import { HelpCard } from '@/components/help/HelpCard';
import { CellValue } from '@/components/list/Cell';
import type { PlaybackFailureRecord, PlaybackFailureSplit } from '@al-ummah/shared-types';

export interface PlaybackFailuresView {
  split: PlaybackFailureSplit;
  items: PlaybackFailureRecord[];
  title?: string | null;
}

/** The Errors item key of a playback failure (api-videos lib/media/playback-failures.ts) */
export const PLAYBACK_FAILURE_ITEM_PREFIX = 'media-playback-failed:';

/** Kept per video by api-videos: the last 30 days, the first 2 KB of a body */
export const PLAYBACK_FAILURE_DAYS = 30;
const BODY_KB = 2;

export const playbackFailuresHref = (videoId: string) => `/media/playback-failures/${encodeURIComponent(videoId)}`;

/** "403 ×2, 404 ×1" (statuses most seen first; "no status" for opaque answers). Pure. */
export function statusList(byStatus: Record<string, number>, locale: Locale, noStatus: string, sep: string): string {
  return Object.entries(byStatus)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([status, n]) => `${status === 'none' ? noStatus : formatNumber(Number(status), locale)} ×${formatNumber(n, locale)}`)
    .join(sep);
}

/** The attempt to show first: the newest real viewer's, else the newest. Pure. */
export function currentAttempt(items: PlaybackFailureRecord[]): PlaybackFailureRecord | null {
  return items.find((i) => i.client === 'viewer') ?? items[0] ?? null;
}

function Row({ label, children, testId }: { label: string; children: React.ReactNode; testId?: string }) {
  return (
    <div className="grid grid-cols-1 gap-x-2 sm:grid-cols-[minmax(0,9rem)_minmax(0,1fr)]" data-testid={testId}>
      <dt className="text-fg-muted">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  );
}

const Code = ({ children }: { children: React.ReactNode }) => (
  <bdi dir="ltr" className="font-mono text-xs text-fg">
    {children}
  </bdi>
);

/** One attempt: the request and the response, side by side on wide screens */
export function RequestResponse({ item, t, locale }: { item: PlaybackFailureRecord; t: Translator; locale: Locale }) {
  const { request, response } = item;
  const headers = Object.entries(response.headers ?? {});
  return (
    <div className="space-y-2" data-testid="playback-attempt" data-client={item.client}>
      <p className="text-sm text-fg-muted">
        {translateDynamic(t, 'playbackFailures.client', item.client)}
        {t('common.sep')}
        <Code>{item.surface}{item.app ? ` ${item.app}${item.appVersion ? ` ${item.appVersion}` : ''}` : ''}</Code>
        {t('common.sep')}
        <LocalTime value={item.at} withTime />
      </p>
      <div className="grid grid-cols-1 items-start gap-3 lg:grid-cols-2">
        <section aria-label={t('playbackFailures.request')} className="rounded border border-border p-3" data-help-exempt="half of one attempt; the playback failures card above explains it">
          <h4 className="mb-2 text-sm font-semibold text-fg">{t('playbackFailures.request')}</h4>
          <dl className="space-y-1 text-sm">
            <Row label={t('playbackFailures.address')} testId="playback-request-url">
              <span className="flex min-w-0 items-baseline gap-1.5" data-testid="playback-url">
                <Code>{request.method}</Code>
                <CellValue value={request.url} kind="url" short={request.url} mono className="min-w-0 text-xs text-fg" testId="playback-url-value" />
              </span>
            </Row>
            {request.refererOrigin && <Row label={t('playbackFailures.referer')}><CellValue value={request.refererOrigin} kind="url" short={request.refererOrigin} className="text-xs text-fg" /></Row>}
            {request.origin && <Row label={t('playbackFailures.origin')}><CellValue value={request.origin} kind="url" short={request.origin} className="text-xs text-fg" /></Row>}
            {request.range && <Row label={t('playbackFailures.range')}><Code>{request.range}</Code></Row>}
            {request.userAgent && <Row label={t('playbackFailures.userAgent')}><CellValue value={request.userAgent} mono className="block text-xs text-fg" testId="playback-user-agent" /></Row>}
            <Row label={t('playbackFailures.provider')}><Code>{item.provider} {item.reason}</Code></Row>
          </dl>
        </section>
        <section aria-label={t('playbackFailures.response')} className="rounded border border-border p-3" data-help-exempt="half of one attempt; the playback failures card above explains it">
          <h4 className="mb-2 text-sm font-semibold text-fg">{t('playbackFailures.response')}</h4>
          <dl className="space-y-1 text-sm">
            <Row label={t('playbackFailures.status')} testId="playback-response-status">
              {response.status === null ? t('playbackFailures.opaque') : <Code>{response.status}{response.statusText ? ` ${response.statusText}` : ''}</Code>}
            </Row>
            {typeof response.timingMs === 'number' && <Row label={t('playbackFailures.timing')}>{t('playbackFailures.ms', { ms: formatNumber(response.timingMs, locale) })}</Row>}
            <Row label={t('playbackFailures.headers')}>
              {headers.length ? (
                <ul className="min-w-0 space-y-0.5">
                  {headers.map(([name, value]) => (
                    <li key={name}><CellValue value={`${name}: ${value}`} mono className="block text-xs text-fg" testId="playback-header" /></li>
                  ))}
                </ul>
              ) : (
                t('playbackFailures.noHeaders')
              )}
            </Row>
          </dl>
          {response.body && (
            <details className="mt-2 text-sm">
              <summary className={`${linkClass} cursor-pointer w-fit`}>{t('playbackFailures.body', { kb: formatNumber(BODY_KB, locale) })}</summary>
              <pre dir="ltr" className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded bg-surface-hover p-2 font-mono text-xs text-fg" data-testid="playback-response-body">{response.body}</pre>
            </details>
          )}
        </section>
      </div>
    </div>
  );
}

/** Who saw it: "Real viewers: 2 failures (403 ×2) · Bots: 14" */
export function PlaybackSplit({ split, t, locale }: { split: PlaybackFailureSplit; t: Translator; locale: Locale }) {
  const none = t('playbackFailures.noStatus');
  const part = (total: number, byStatus: Record<string, number>) => (total ? `${formatNumber(total, locale)} (${statusList(byStatus, locale, none, t('common.listSep'))})` : formatNumber(0, locale));
  return (
    <p className="text-sm text-fg" data-testid="playback-split" data-viewer={split.viewer.total} data-bot={split.bot.total}>
      {t('playbackFailures.split', { viewer: part(split.viewer.total, split.viewer.byStatus), bot: part(split.bot.total, split.bot.byStatus), days: PLAYBACK_FAILURE_DAYS })}
      {split.unknown.total > 0 && `${t('common.sep')}${t('playbackFailures.unknownSplit', { unknown: part(split.unknown.total, split.unknown.byStatus) })}`}
    </p>
  );
}

/** On the Errors item: the split, the current attempt and a link to all attempts */
export function PlaybackFailuresPanel({ videoId, view, t, locale }: { videoId: string; view: PlaybackFailuresView | null; t: Translator; locale: Locale }) {
  if (!view) return <p className="mt-2 text-sm text-fg-muted" data-testid="playback-failures-unavailable">{t('playbackFailures.loadFailed')}</p>;
  const current = currentAttempt(view.items);
  return (
    <HelpCard as="div" help="errors.playback-failures" className="mt-3 space-y-3" data-testid="playback-failures">
      <PlaybackSplit split={view.split} t={t} locale={locale} />
      {current ? <RequestResponse item={current} t={t} locale={locale} /> : <p className="text-sm text-fg-muted">{t('playbackFailures.empty', { days: PLAYBACK_FAILURE_DAYS })}</p>}
      {view.items.length > 0 && (
        <Link href={playbackFailuresHref(videoId)} className={linkClass} data-testid="playback-failures-history">
          {t('playbackFailures.history', { count: formatNumber(view.items.length, locale) })}
        </Link>
      )}
    </HelpCard>
  );
}
