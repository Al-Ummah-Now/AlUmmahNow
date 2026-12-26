/** The jobs dashboard's filters in the page's address, the earlier page's links included. */
import { ADMIN_JOB_STATUSES, isJobPipeline, JOB_STATE_FILTER_KEYS, type JobPipeline, type JobStateFilter } from '@al-ummah/shared-types';

import { parsePageSize, type PageSize } from '@/lib/list/page-size';

export const JOB_HOURS = [1, 24] as const;

export interface JobsView {
  pipeline?: JobPipeline;
  state?: JobStateFilter;
  channel?: string;
  hours?: number;
  /** From links of other pages: one kind of job, or one item's jobs */
  kind?: string;
  targetKind?: string;
  targetId?: string;
  /** The open job */
  job?: string;
  /** Rows per read, when it is not this admin's own on this device */
  pageSize?: PageSize;
}

/** The earlier page's `status` → the filter it stands for now; `all` is none */
const LEGACY_STATUS: Readonly<Partial<Record<string, JobStateFilter>>> = { queued: 'queued', retrying: 'queued', running: 'running', succeeded: 'succeeded', failed: 'failed', cancelled: 'cancelled' } satisfies Record<(typeof ADMIN_JOB_STATUSES)[number], JobStateFilter>;
const ID = /^[A-Za-z0-9_.:@|-]{1,200}$/;

type Get = (name: string) => string | null | undefined;

/** Anything the page does not know is left out, never an error: an old or mistyped link still opens the page. */
export function readJobsView(get: Get): JobsView {
  const id = (name: string) => {
    const v = get(name);
    return v && ID.test(v) ? v : undefined;
  };
  const pipeline = get('pipeline');
  const state = get('state');
  const hours = Number(get('hours'));
  const targetKind = id('targetKind');
  const targetId = id('targetId');
  const job = get('job');
  return clean({
    pipeline: isJobPipeline(pipeline) ? pipeline : undefined,
    state: JOB_STATE_FILTER_KEYS.includes(state as JobStateFilter) ? (state as JobStateFilter) : LEGACY_STATUS[get('status') ?? ''],
    channel: id('channel'),
    hours: (JOB_HOURS as readonly number[]).includes(hours) ? hours : undefined,
    kind: id('kind'),
    ...(targetKind && targetId ? { targetKind, targetId } : {}),
    job: job && job.length <= 400 ? job : undefined,
    pageSize: parsePageSize(get('pageSize')),
  });
}

function clean(view: JobsView): JobsView {
  return Object.fromEntries(Object.entries(view).filter(([, v]) => v !== undefined)) as JobsView;
}

export function jobsHref(view: JobsView): string {
  const q = new URLSearchParams(Object.entries(clean(view)).map(([k, v]) => [k, String(v)]));
  const text = q.toString();
  return `/operations/jobs${text ? `?${text}` : ''}`;
}

/** What the API is asked for; `from` is fixed by the caller, so every page of one list covers the same time */
export function jobsApiQuery(view: JobsView, from: number | undefined): Record<string, string | number | undefined> {
  return { pipeline: view.pipeline, state: view.state, channelId: view.channel, kind: view.kind, targetKind: view.targetKind, targetId: view.targetId, from };
}
export const jobsFrom = (view: JobsView, now: number): number | undefined => (view.hours ? now - view.hours * 3_600_000 : undefined);
/** Two views with the same list, whatever job is open */
export const listKey = (view: JobsView): string => jobsHref({ ...view, job: undefined });
export const hasFilters = (view: JobsView): boolean => listKey({ ...view, pageSize: undefined }) !== '/operations/jobs';
