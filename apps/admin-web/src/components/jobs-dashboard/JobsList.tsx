'use client';

/** The live list: its filters and one row per job. */
import { isOpenJobState, JOB_PIPELINES, JOB_STATE_FILTER_KEYS, type AdminJob, type JobSummary } from '@al-ummah/shared-types';
import { jobTargetLabel, transcriptLines } from '@/components/content/job-helpers';
import { Chip } from '@/components/content/parts';
import { TranscriptCounts } from '@/components/content/transcript-counts';
import { LocalTime } from '@/components/LocalTime';
import { Select } from '@/components/select/Select';
import { fieldClass, linkClass } from '@/components/ui';
import { useLanguage } from '@/i18n/I18nProvider';
import { hasFilters, JOB_HOURS, jobsHref, type JobsView } from '@/lib/jobs/query';
import { attemptText, kindText, pipelineText, stateText, stateTone } from '@/lib/jobs/words';
import { useJobNames, whyText } from './parts';

export function Filters({ view, channels, onChange }: { view: JobsView; channels: ReadonlyMap<string, string>; onChange: (next: JobsView) => void }) {
  const { t } = useLanguage();
  const select = (name: 'pipeline' | 'state' | 'channel' | 'hours', label: string, all: string, options: readonly (readonly [string, string])[]) => (
    <Select
      className={`${fieldClass} w-full min-w-0`}
      aria-label={label}
      value={String(view[name] ?? '')}
      onChange={(e) => onChange({ ...view, [name]: e.target.value ? (name === 'hours' ? Number(e.target.value) : e.target.value) : undefined })}
      data-testid={`jobs-filter-${name}`}
    >
      <option value="">{all}</option>
      {options.map(([value, text]) => (
        <option key={value} value={value}>
          {text}
        </option>
      ))}
    </Select>
  );
  // A job over the whole site is named so, never by its code name
  const target = view.targetId ? jobTargetLabel({ kind: view.kind as AdminJob['kind'] | undefined, targetKind: view.targetKind as AdminJob['targetKind'], targetId: view.targetId }) : null;
  return (
    <div className="grid gap-2 px-4 pb-4 sm:grid-cols-2 xl:grid-cols-4" data-testid="jobs-filters">
      {select('pipeline', t('jobsDash.list.filterPipeline'), t('jobsDash.list.allPipelines'), JOB_PIPELINES.map((p) => [p, pipelineText(t, p)]))}
      {select('state', t('jobsDash.list.filterState'), t('jobsDash.list.allStates'), JOB_STATE_FILTER_KEYS.map((s) => [s, stateText(t, s)]))}
      {select('channel', t('jobsDash.list.filterChannel'), t('jobsDash.list.allChannels'), [...channels].sort(([, a], [, b]) => a.localeCompare(b)))}
      {select('hours', t('jobsDash.list.filterTime'), t('jobsDash.list.allTimes'), JOB_HOURS.map((h) => [String(h), t(`jobsDash.list.hours${h}`)]))}
      {view.kind && <p className="self-center text-fg-muted">{t('jobsDash.list.onlyKind', { kind: kindText(t, view.kind) })}</p>}
      {target && (
        <p className="self-center break-all text-fg-muted" data-testid="jobs-target-filter">
          {target.id === null ? t(target.label) : t('jobsDash.list.onlyItem', { id: target.id })}
        </p>
      )}
      {hasFilters(view) && (
        <button type="button" className={`${linkClass} justify-self-start text-start`} onClick={() => onChange({ pageSize: view.pageSize })} data-testid="jobs-filters-clear">
          {t('jobsDash.list.clear')}
        </button>
      )}
    </div>
  );
}

/** One line of the list; from lg its cells sit on the list's own columns, so they line up from row to row */
export function JobRow({ job, view, now, onOpen }: { job: JobSummary; view: JobsView; now: number; onOpen: (id: string) => void }) {
  const { t, locale } = useLanguage();
  const { title, under } = useJobNames(job);
  const why = whyText(t, job);
  // Not in the answer at all (an earlier admin-api, or they could not be read): nothing is said
  const transcripts = job.transcripts === undefined ? [] : transcriptLines({ kind: job.kind, status: job.state, result: job.transcripts }, isOpenJobState(job.state));
  // A clock time alone says nothing about another day
  const old = now - job.updatedAt > 12 * 3_600_000;
  return (
    <li className="relative grid items-center gap-2 border-t border-border px-4 py-3 text-start hover:bg-surface-hover lg:col-span-full lg:grid-cols-subgrid" data-testid="job-row" data-job={job.id} data-state={job.state}>
      <div className="min-w-0">
        {/* The link covers the whole row; the signs with a tooltip sit above it */}
        <a
          href={jobsHref({ ...view, job: job.id })}
          className="font-semibold text-link [overflow-wrap:anywhere] after:absolute after:inset-0 after:content-[''] focus:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-focus"
          onClick={(e) => {
            // A new tab or window opens the link as usual
            if (e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
            e.preventDefault();
            onOpen(job.id);
          }}
          data-testid="job-open"
        >
          <bdi>{title}</bdi>
        </a>
        {under && <span className="block text-fg-muted">{under}</span>}
      </div>
      <span>{pipelineText(t, job.pipeline)}</span>
      <span>
        <span className="relative z-10">
          <Chip tone={stateTone(job.state)} help="operations.jobs-state">
            {stateText(t, job.state)}
          </Chip>
        </span>
      </span>
      <div>
        {why}
        <span className="block text-xs text-fg-muted">
          {attemptText(t, locale, job)}
        </span>
        <TranscriptCounts lines={transcripts} />
      </div>
      <span className="relative z-10 text-fg-muted tabular-nums">
        <LocalTime value={job.updatedAt} clock withTime={old} />
      </span>
    </li>
  );
}
