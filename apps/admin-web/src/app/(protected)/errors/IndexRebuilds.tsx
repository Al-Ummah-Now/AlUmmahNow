'use client';

/**
 * Errors page › Index rebuilds (super admins; owner rule 2026-12-09: every job has a manual trigger and
 * live progress). Every index the admin lists and site search read, whether or not a check flagged it:
 * its last run (status, when, who started it, the result or why it failed), Rebuild behind an in-app
 * confirm, live progress while a run goes, and a link to its runs on Operations › Jobs.
 *
 * Rebuild queues the same job as the flagged Rebuild buttons above it (admin-api
 * POST /api/processing/index-rebuilds, audited as rebuild_ownership_index); a second press while one
 * runs gets that run back. While any run is active the section asks for the state again every few
 * seconds, and at once on each admin:jobs live event; when a run ends the page refreshes, so the
 * sections it cleared (out of sync, not filled yet) go away.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from '@/components/AppLink';
import { HelpCard } from '@/components/help/HelpCard';
import { LocalTime } from '@/components/LocalTime';
import { personView } from '@/components/audit/audit-model';
import { PersonName } from '@/components/audit/Named';
import { useNames } from '@/components/audit/useNames';
import { fillNodes } from '@/components/audit/fill';
import { Chip } from '@/components/content/parts';
import { JobStatusChip } from '@/components/content/job-status-chip';
import { ConfirmDialog } from '@/components/content/actions';
import { jobErrorWords } from '@/components/content/job-helpers';
import { linkClass, secondaryButtonClass } from '@/components/ui';
import { getIndexRebuilds, startAnyIndexRebuild } from '@/lib/api/admin';
import type { IndexRebuildKind, IndexRebuildState } from '@/lib/api/types';
import { useLanguage } from '@/i18n/I18nProvider';
import { useAdminLive } from '@/lib/live/useAdminLive';
import { logger } from '@/lib/logger-client';
import { REBUILD_KIND_ABOUT, REBUILD_KIND_LABEL, flagLabel, isActiveRebuild, rebuildJobsHref, runSummary, startedBy, summaryParams } from './index-rebuilds-model';

/** How often the section asks again while a rebuild runs (the live socket usually answers sooner). */
export const REBUILDS_POLL_MS = 3000;

type Notice = { kind: IndexRebuildKind; tone: 'info' | 'error'; text: string };

export function IndexRebuilds({ initial }: { initial: IndexRebuildState[] }) {
  const { t } = useLanguage();
  const router = useRouter();
  const [items, setItems] = useState(initial);
  const [confirm, setConfirm] = useState<IndexRebuildKind | null>(null);
  const [starting, setStarting] = useState<IndexRebuildKind | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const anyActive = items.some((i) => isActiveRebuild(i.job));
  const wasActive = useRef(anyActive);
  // One request per confirm, however often the dialog's form is sent before React re-renders
  const inFlight = useRef(false);
  // Each read of the state, and each start, takes the next number: an answer only lands while it is the
  // latest, so a read sent before Rebuild cannot put back the state from before the queued run
  const generation = useRef(0);
  // Where focus goes once a press is answered: the row's status (or its alert), not the disabled button
  const [focusTo, setFocusTo] = useState<{ kind: IndexRebuildKind; region: 'status' | 'alert' } | null>(null);
  const regions = useRef(new Map<string, HTMLElement>());

  // A server render with newer state (a refresh) wins over what the section had
  useEffect(() => setItems(initial), [initial]);

  const refetch = useCallback(async () => {
    const mine = ++generation.current;
    const result = await getIndexRebuilds().catch(() => null);
    if (mine !== generation.current) return;
    if (result?.ok) setItems(result.data.items);
    else logger.warn('[errors] Index rebuilds: state could not be read', { status: result && !result.ok ? result.status : 0 });
  }, []);

  // The admin:jobs events move it; while the socket is down, useAdminLive asks every few seconds (visible tabs only)
  useAdminLive(['jobs'], () => void refetch(), { poll: () => void refetch(), pollMs: REBUILDS_POLL_MS, enabled: anyActive, catchUpOnFirstLive: true });

  useEffect(() => {
    if (!focusTo) return;
    regions.current.get(`${focusTo.kind}:${focusTo.region}`)?.focus();
    setFocusTo(null);
  }, [focusTo]);

  // "Rebuild queued" / "already running" is about the run in progress: once it ends, its result line says the rest
  useEffect(() => {
    if (notice?.tone !== 'info') return;
    if (!isActiveRebuild(items.find((i) => i.kind === notice.kind)?.job ?? null)) setNotice(null);
  }, [items, notice]);

  // A run ended: the page's other sections (flags, counts) may have changed
  useEffect(() => {
    if (wasActive.current && !anyActive) router.refresh();
    wasActive.current = anyActive;
  }, [anyActive, router]);

  async function start(kind: IndexRebuildKind) {
    if (inFlight.current) return;
    inFlight.current = true;
    setConfirm(null);
    setStarting(kind);
    setNotice(null);
    generation.current++;
    const result = await startAnyIndexRebuild(kind).catch((error: unknown) => {
      logger.error('[errors] Index rebuild request failed', { kind, error: error instanceof Error ? error.message : String(error) });
      return null;
    });
    inFlight.current = false;
    setStarting(null);
    if (!result || !result.ok) {
      logger.warn('[errors] Index rebuild refused', { kind, status: result && !result.ok ? result.status : 0 });
      setNotice({ kind, tone: 'error', text: result && !result.ok && result.status === 401 ? t('errors.notAuthenticated') : t('errorsPage.rebuildFailed') });
      setFocusTo({ kind, region: 'alert' });
      return;
    }
    const { job, existing } = result.data;
    // Whatever read was on its way left before this run existed
    generation.current++;
    setItems((prev) => prev.map((i) => (i.kind === kind ? { ...i, job } : i)));
    setNotice({ kind, tone: 'info', text: t(existing ? 'errorsPage.rebuildRunning' : 'errorsPage.rebuildQueued') });
    setFocusTo({ kind, region: 'status' });
  }

  const region = (kind: IndexRebuildKind, which: 'status' | 'alert') => (el: HTMLElement | null) => {
    if (el) regions.current.set(`${kind}:${which}`, el);
    else regions.current.delete(`${kind}:${which}`);
  };

  const confirming = confirm ? t(REBUILD_KIND_LABEL[confirm]) : '';

  return (
    <section aria-labelledby="errors-index-rebuilds" data-testid="errors-index-rebuilds-section">
      <HelpCard as="div" help="errors.index-rebuilds" className="bg-surface border border-border rounded-lg" data-testid="errors-index-rebuilds">
        <div className="px-4 pt-4 pb-3 border-b border-border">
          <h2 id="errors-index-rebuilds" className="text-base font-semibold text-fg">{t('errorsPage.rebuildsTitle')}</h2>
          <p className="mt-1 text-sm text-fg-muted max-w-3xl">{t('errorsPage.rebuildsHint')}</p>
        </div>
        <ul aria-label={t('errorsPage.rebuildsCaption')}>
          {items.map((item) => {
            const label = t(REBUILD_KIND_LABEL[item.kind]);
            const job = item.job;
            const active = isActiveRebuild(job);
            const summary = job ? runSummary(item.kind, job) : null;
            const failed = job?.status === 'failed';
            const rowNotice = notice?.kind === item.kind ? notice : null;
            return (
              <li key={item.kind} className="px-4 py-3 border-b border-border last:border-0 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between" data-rebuild-kind={item.kind} data-rebuild-status={job?.status ?? 'never'}>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium text-fg">{label}</span>
                    {item.flagged && (
                      <Chip help="errors.index-rebuild-flag" tone="warn" testId="index-rebuild-flag">
                        {t(flagLabel(item.kind))}
                      </Chip>
                    )}
                  </div>
                  <p className="mt-0.5 text-sm text-fg-muted">{t(REBUILD_KIND_ABOUT[item.kind])}</p>
                  {job ? (
                    <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-fg-muted" data-testid="index-rebuild-last">
                      <JobStatusChip job={job} />
                      <span>{fillNodes(t('errorsPage.rebuildsLastRun'), { when: <LocalTime value={job.finishedAt ?? job.updatedAt} withTime /> })}</span>
                      {/* Phones wrap this row: a dot left at a line's end reads as noise there */}
                      <span aria-hidden="true" className="hidden sm:inline">·</span>
                      <StartedBy actorId={job.actorId} />
                      <Link href={rebuildJobsHref(job)} className={linkClass} aria-label={t('errorsPage.rebuildsOpenJobFor', { index: label })} data-testid="index-rebuild-job-link">
                        {t('errorsPage.rebuildsOpenJob')}
                      </Link>
                    </div>
                  ) : (
                    <p className="mt-2 text-xs text-fg-muted" data-testid="index-rebuild-never">{t('errorsPage.rebuildsNever')}</p>
                  )}
                  {/* Always mounted, so a screen reader hears each change: progress, the result once done, the queued note */}
                  <div role="status" tabIndex={-1} ref={region(item.kind, 'status')} className="focus:outline-none" data-testid="index-rebuild-status">
                    {summary && (
                      <p className="mt-1 text-sm text-fg tabular-nums" data-testid={active ? 'index-rebuild-progress' : 'index-rebuild-result'}>
                        {t(summary.key, summaryParams(summary, (k) => t(k)))}
                      </p>
                    )}
                    {rowNotice?.tone === 'info' && (
                      <p className="mt-1 text-sm text-fg-muted" data-testid="index-rebuild-message">
                        {rowNotice.text}
                      </p>
                    )}
                  </div>
                  {/* And failures: a run that failed, or a press that was refused */}
                  <div role="alert" tabIndex={-1} ref={region(item.kind, 'alert')} className="focus:outline-none" data-testid="index-rebuild-alert">
                    {failed && job?.lastError && (
                      <p className="mt-1 text-sm text-danger-fg" data-testid="index-rebuild-error">
                        {t('errorsPage.rebuildsFailedWhy', { reason: t(jobErrorWords(job.lastError)) })}
                      </p>
                    )}
                    {rowNotice?.tone === 'error' && (
                      <p className="mt-1 text-sm text-danger-fg" data-testid="index-rebuild-message">
                        {rowNotice.text}
                      </p>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  className={`${secondaryButtonClass} shrink-0 self-start min-h-11 sm:min-h-0`}
                  disabled={active || starting !== null}
                  // While it queues, the visible "Queuing…" is the name (a fixed label would hide it)
                  aria-label={starting === item.kind ? undefined : t('errorsPage.rebuildFor', { index: label })}
                  aria-busy={starting === item.kind || undefined}
                  onClick={() => setConfirm(item.kind)}
                  data-testid={`index-rebuilds-button-${item.kind.replace(':', '-')}`}
                >
                  {starting === item.kind ? t('errorsPage.rebuilding') : t('errorsPage.rebuild')}
                </button>
              </li>
            );
          })}
        </ul>
      </HelpCard>
      <ConfirmDialog
        open={confirm !== null}
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          if (confirm) void start(confirm);
        }}
        title={t('errorsPage.rebuildsConfirmTitle', { index: confirming })}
        body={t('errorsPage.rebuildsConfirmBody')}
        bullets={confirm ? [t(REBUILD_KIND_ABOUT[confirm]), t('errorsPage.rebuildsConfirmRunning')] : []}
        confirmLabel={t('errorsPage.rebuild')}
        filledConfirm
        testId="index-rebuilds-confirm"
      />
    </section>
  );
}

/**
 * Who started the run, by name (the shared names lookup: display name, then first and last name, then the
 * email for roles that may see it). The weekly maintenance says so; "an admin" only when nothing is known of
 * the account any more (deleted) or the names could not be read.
 */
function StartedBy({ actorId }: { actorId: string }) {
  const { t } = useLanguage();
  const key = startedBy({ actorId });
  const names = useNames(key === 'errorsPage.rebuildsByMaintenance' ? [] : [{ kind: 'user', id: actorId }]);
  if (key === 'errorsPage.rebuildsByMaintenance') return <span data-testid="index-rebuild-actor">{t(key)}</span>;
  const person = personView(actorId, names, t);
  if (person.unknown) return <span data-testid="index-rebuild-actor">{t('errorsPage.rebuildsByAdmin')}</span>;
  return <span data-testid="index-rebuild-actor">{fillNodes(t('errorsPage.rebuildsByPerson'), { actor: <PersonName person={person} showEmail={false} /> })}</span>;
}
