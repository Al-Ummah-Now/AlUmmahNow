'use client';

import { useId } from 'react';
import { AGENT_PULL_MAX_RETRIES, formatPercent } from '@al-ummah/shared-types';
import type { PullJobRow, PullStatus } from '@/lib/api/agents';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatNumber, type MessageKey } from '@/i18n/translate';
import Link from '@/components/AppLink';
import { cardClass, ErrorAlert, linkClass } from '@/components/ui';
import { Chip, EmptyState, type ChipTone } from '@/components/content/parts';
import { stackTable } from '@/components/stack-table';
import { LocalTime } from '@/components/LocalTime';
import { UserName } from '@/components/audit/UserName';
import { HelpCard } from '@/components/help/HelpCard';

const TH = 'text-start px-3 sm:px-4 py-3 text-fg-muted font-medium whitespace-nowrap text-sm';
const TD = 'px-3 sm:px-4 py-3 align-top text-sm';

const STATUS: Record<PullStatus, { label: MessageKey; tone: ChipTone }> = {
  queued: { label: 'agents.pullQueued', tone: 'neutral' },
  pulling: { label: 'agents.pullPulling', tone: 'info' },
  done: { label: 'agents.pullDone', tone: 'good' },
  failed: { label: 'agents.pullFailed', tone: 'bad' },
};

const ERRORS: Record<string, MessageKey> = {
  pull_source_404: 'agents.pullError404',
  pull_timeout: 'agents.pullErrorTimeout',
  pull_source_unreachable: 'agents.pullErrorUnreachable',
  pull_source_too_large: 'agents.pullErrorTooLarge',
  pull_source_bad_format: 'agents.pullErrorFormat',
  media_unavailable: 'agents.pullErrorDeleted',
};

const FILTERS: ReadonlyArray<{ status: PullStatus | null; label: MessageKey }> = [
  { status: null, label: 'agents.pullsAll' },
  { status: 'failed', label: 'agents.pullFailed' },
  { status: 'pulling', label: 'agents.pullPulling' },
  { status: 'queued', label: 'agents.pullQueued' },
  { status: 'done', label: 'agents.pullDone' },
];

/** File sizes in the admin's language: MB under a GB, GB above. */
function size(bytes: number, n: (value: number) => string, t: (key: MessageKey, params?: Record<string, string>) => string): string {
  const gb = bytes / 1024 ** 3;
  return gb >= 1 ? t('agents.sizeGb', { size: n(Math.round(gb * 10) / 10) }) : t('agents.sizeMb', { size: n(Math.max(1, Math.round(bytes / 1024 ** 2))) });
}

/**
 * URL pulls (Troubleshooting, the `video_pull` queue): each video an assistant or the CLI asked us
 * to copy from a link, how far the copy got, its attempts and why it failed. The link itself is
 * never kept or shown, only its host.
 */
export function AgentPullsTable({ pulls, status }: { pulls: PullJobRow[] | null; status: PullStatus | null }) {
  const { t, locale } = useLanguage();
  const ids = useId();
  const n = (value: number) => formatNumber(value, locale);
  return (
    <HelpCard help="operations.agent-pulls" className={cardClass} aria-labelledby={`${ids}-title`} data-testid="agent-pulls">
      <h2 id={`${ids}-title`} className="text-lg font-semibold text-fg mb-1">{t('agents.pullsTitle')}</h2>
      <p className="text-sm text-fg-muted mb-4 max-w-prose">{t('agents.pullsHint', { retries: n(AGENT_PULL_MAX_RETRIES) })}</p>
      <nav aria-label={t('agents.pullsFilter')} className="mb-4 flex flex-wrap gap-2" data-testid="agent-pulls-filters">
        {FILTERS.map((f) => {
          const current = f.status === status;
          return (
            <Link
              key={f.status ?? 'all'}
              href={f.status ? `/operations/agents?pulls=${f.status}` : '/operations/agents'}
              aria-current={current ? 'page' : undefined}
              className={`rounded-full border px-3 py-1 text-sm ${current ? 'border-accent bg-accent text-on-accent' : 'border-border text-fg hover:bg-surface-hover'}`}
            >
              {t(f.label)}
            </Link>
          );
        })}
      </nav>
      {pulls === null ? (
        <ErrorAlert testId="agent-pulls-failed">{t('agents.pullsLoadFailed')}</ErrorAlert>
      ) : pulls.length === 0 ? (
        <EmptyState>{t(status ? 'agents.pullsEmptyStatus' : 'agents.pullsEmpty')}</EmptyState>
      ) : (
        <div className="relative border border-border rounded-lg overflow-x-auto">
          <table {...stackTable.table} className={`w-full ${stackTable.className}`} data-testid="agent-pulls-table">
            <caption className="sr-only">{t('agents.pullsTitle')}</caption>
            <thead {...stackTable.rowgroup} className="border-b border-border">
              <tr {...stackTable.row}>
                <th {...stackTable.columnheader} className={TH} scope="col">{t('agents.colVideo')}</th>
                <th {...stackTable.columnheader} className={TH} scope="col">{t('agents.colStatus')}</th>
                <th {...stackTable.columnheader} className={TH} scope="col">{t('agents.colProblem')}</th>
                <th {...stackTable.columnheader} className={TH} scope="col">{t('agents.colUpdated')}</th>
              </tr>
            </thead>
            <tbody {...stackTable.rowgroup}>
              {pulls.map((p) => {
                const shown = STATUS[p.status];
                const progress = p.bytes > 0 ? Math.min(1, p.stored / p.bytes) : 0;
                return (
                  <tr {...stackTable.row} key={p.videoId} className="border-b border-border last:border-0" data-testid="agent-pull-row" data-status={p.status}>
                    <th {...stackTable.rowheader} scope="row" className={`${TD} text-start font-normal`}>
                      <Link href={`/videos/${encodeURIComponent(p.videoId)}`} className={`${linkClass} font-mono`} dir="ltr">{p.videoId}</Link>
                      <span className="block text-xs text-fg-muted">
                        {t('agents.pullFrom', { host: p.sourceHost, size: size(p.bytes, n, t) })}
                      </span>
                      <span className="block text-xs text-fg-muted"><UserName id={p.userId} showEmail={false} /></span>
                    </th>
                    <td {...stackTable.cell(t('agents.colStatus'))} className={TD}>
                      <Chip tone={shown.tone} help="operations.agent-status">{t(shown.label)}</Chip>
                      {p.status === 'pulling' && <span className="ms-2 tabular-nums text-fg-muted">{formatPercent(locale, progress)}</span>}
                      {p.attempts > 0 && p.status !== 'done' && <span className="block text-xs text-fg-muted">{t('agents.pullAttempts', { count: n(p.attempts) })}</span>}
                    </td>
                    <td {...stackTable.cell(t('agents.colProblem'))} className={`${TD} max-w-md empty:hidden`}>
                      {p.errorCode && p.status !== 'done' ? <span className="text-fg">{t(ERRORS[p.errorCode] ?? 'agents.pullErrorUnreachable')}</span> : null}
                    </td>
                    <td {...stackTable.cell(t('agents.colUpdated'))} className={`${TD} text-fg-muted whitespace-nowrap`}>
                      <LocalTime value={p.updatedAt} withTime />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </HelpCard>
  );
}
