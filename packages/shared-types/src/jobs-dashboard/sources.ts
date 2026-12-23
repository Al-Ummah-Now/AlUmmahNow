/**
 * The sources of the jobs dashboard, one adapter each: how a source row reads as a job, and what Retry and
 * Cancel mean for it. Rows arrive from the outbox triggers (migrations: search 0160, reports 0068, costs 0010,
 * status 0006) as the JSON those triggers write; workers without a job row send a JobSnapshot themselves.
 *
 * A new job family gets its line here, in registry.ts, and in the docs' source table.
 */
import type { NeedsActionRetry } from '../error-reporting/types.ts';
import type { AdminJobKind } from '../admin-content.ts';
import { TRANSCODER_USD_PER_SECOND } from '../transcode-limit.ts';
import { ADMIN_JOB_PIPELINES } from './registry.ts';
import { jobReason } from './reasons.ts';
import type { JobHead, JobSnapshot, JobSourceDb, JobState } from './model.ts';

/** A row as the trigger wrote it */
export type JobRow = Readonly<Record<string, unknown>>;
type Snapshot = Omit<JobSnapshot, 'id' | 'src'>;

export interface JobSource {
  /** The database whose outbox carries it; null: a worker sends it */
  db: JobSourceDb | null;
  /** The row as a job; null when the row is no job (a newsletter draft) */
  read?: (row: JobRow, id: string, at: number) => Snapshot | null;
  /** What a deleted row means: `erase` drops the job and its log, `done` is a success, `keep` is the source tidying up */
  removed?: 'erase' | 'done' | 'keep';
  /** How to run it again; null: not from here */
  retry?: (ref: Record<string, string>, head: Pick<JobHead, 'kind'>) => NeedsActionRetry | null;
  /** The states Cancel works in, through this source's own cancel */
  cancel?: readonly JobState[];
  /** Retry of a cancelled job, not only a failed one */
  retryCancelled?: boolean;
}

const s = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : typeof v === 'number' ? String(v) : null);
const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0);
/** ISO text, Unix seconds or Unix ms → ms */
export function jobTime(v: unknown): number | null {
  if (typeof v === 'number' && v > 0) return v < 1e11 ? Math.round(v * 1000) : Math.round(v);
  if (typeof v !== 'string' || !v) return null;
  const t = Date.parse(/^\d{4}-\d\d-\d\d \d\d:/.test(v) ? `${v.replace(' ', 'T')}Z` : v);
  return Number.isNaN(t) ? null : t;
}
const usd = (v: unknown): number => Math.round(n(v) * 1_000_000);
const percent = (done: unknown, total: unknown): number | null => (n(total) > 0 ? Math.max(0, Math.min(100, Math.round((n(done) / n(total)) * 100))) : null);
const api = (path: string, body: Record<string, unknown>): NeedsActionRetry => ({ kind: 'service', service: 'api-videos', path, body });
const builtin = (handler: string, args: Record<string, string>): NeedsActionRetry => ({ kind: 'builtin', handler, args });

function times(row: JobRow, at: number, created: unknown = row.created_at): Pick<Snapshot, 'createdAt' | 'updatedAt' | 'startedAt' | 'finishedAt'> {
  return { createdAt: jobTime(created) ?? at, updatedAt: jobTime(row.updated_at) ?? at, startedAt: jobTime(row.started_at), finishedAt: jobTime(row.finished_at) };
}
/** A source status through its map; one nobody mapped reads as running, so it stays in sight */
const to = (map: Readonly<Record<string, JobState>>, status: unknown): JobState => map[String(status)] ?? 'running';
const failure = (state: JobState, text: unknown): string | null => (state === 'failed' || state === 'retrying' || state === 'waiting' || state === 'skipped' || state === 'dlq' ? jobReason(text) : null);

/** Emails: queued, sent, sunk (QA's sink), skipped, failed */
const MAIL: Readonly<Record<string, JobState>> = { queued: 'queued', sending: 'running', sent: 'succeeded', sunk: 'succeeded', skipped: 'skipped', failed: 'failed' };
function mail(kind: string, status: unknown, error: unknown, row: JobRow, at: number, more: Partial<Snapshot> = {}): Snapshot {
  const state = to(MAIL, status);
  return { pipeline: 'mail', kind, state, reason: failure(state, error ?? (state === 'failed' ? 'gave_up' : null)), ...times(row, at), ...more };
}

/** Workers AI: $0.011 per 1,000 neurons */
const MICROS_PER_NEURON = 11;

export const JOB_SOURCES = {
  // ── SEARCH_DB ─────────────────────────────────────────────────────────
  admin: {
    db: 'search',
    removed: 'erase',
    read: (r, id, at) => {
      const kind = String(r.kind);
      const state = to({ queued: 'queued', running: 'running', retrying: 'retrying', succeeded: 'succeeded', failed: 'failed', cancelled: 'cancelled' }, r.status);
      const target = s(r.target_kind);
      const targetId = s(r.target_id);
      return {
        pipeline: ADMIN_JOB_PIPELINES[kind as AdminJobKind] ?? 'admin',
        kind,
        scope: kind === 'csam.contain' ? 'super' : 'admin',
        item: target && targetId ? { kind: target, id: targetId } : null,
        channelId: target === 'channel' ? targetId : s(r.channel_id),
        state,
        reason: failure(state, r.last_error),
        attempt: n(r.attempts),
        nextRunAt: jobTime(r.next_run_at),
        ...times(r, at),
        ref: { jobId: id, kind },
      };
    },
    retry: (ref, head) => api('/internal/admin/jobs/retry', { jobId: ref.jobId, kind: head.kind }),
    retryCancelled: true,
    cancel: ['queued', 'running', 'retrying'],
  },
  transcode: {
    db: 'search',
    removed: 'erase',
    read: (r, id, at) => {
      const state = to({ queued: 'queued', transcoding: 'running', ready: 'succeeded', failed: 'failed', cancelled: 'cancelled' }, r.status);
      return {
        pipeline: 'media',
        kind: 'transcode',
        item: { kind: 'video', id },
        channelId: s(r.channel_id),
        state,
        reason: failure(state, r.error),
        attempt: state === 'queued' ? n(r.attempts) : Math.max(1, n(r.attempts)),
        run: s(r.job_id),
        ...times(r, at, r.queued_at),
        finishedAt: jobTime(state === 'succeeded' ? r.ready_at : r.failed_at),
        costMicros: usd(n(r.container_seconds) * TRANSCODER_USD_PER_SECOND),
        ref: { videoId: id },
      };
    },
    retry: (ref) => api('/internal/media/retry', { videoId: ref.videoId, onlyFailed: true }),
    cancel: ['queued', 'running', 'retrying'],
  },
  removal: {
    db: 'search',
    removed: 'erase',
    read: (r, id, at) => {
      const state = to({ scheduled: 'waiting', removing: 'running', removed: 'succeeded', cancelled: 'cancelled', failed: 'failed' }, r.status);
      return { pipeline: 'media', kind: 'bunny-removal', item: { kind: 'video', id }, channelId: s(r.channel_id), state, reason: state === 'waiting' ? 'scheduled_for_later' : failure(state, r.error), attempt: n(r.attempts), ...times(r, at, r.scheduled_at), finishedAt: jobTime(r.removed_at), nextRunAt: state === 'waiting' ? jobTime(r.delete_after) : null, ref: { videoId: id } };
    },
    retry: (ref) => api('/internal/media/backfill/removals/retry', { videoId: ref.videoId }),
  },
  backfill: {
    db: 'search',
    removed: 'keep',
    read: (r, _id, at) => {
      const state = to({ estimating: 'running', estimated: 'waiting', running: 'running', paused: 'waiting', stopped_budget: 'waiting', cancelled: 'cancelled', done: 'succeeded', failed: 'failed' }, r.status);
      const reason = r.status === 'stopped_budget' ? 'budget' : state === 'waiting' ? (r.status === 'paused' ? 'paused' : 'needs_a_choice') : failure(state, r.stop_reason);
      return { pipeline: 'media', kind: 'backfill', state, phase: s(r.status), reason, ...times(r, at) };
    },
  },
  caption: {
    db: 'search',
    removed: 'erase',
    read: (r, id, at) => {
      const state = to({ queued: 'queued', waiting_budget: 'waiting', extracting: 'running', transcribing: 'running', translating: 'running', postprocessing: 'running', ready: 'succeeded', failed: 'failed', cancelled: 'cancelled' }, r.status);
      return {
        pipeline: 'captions',
        kind: r.kind === 'translate' || r.kind === 'transcribe-kids' ? r.kind : 'transcribe',
        item: { kind: 'video', id: String(r.video_id) },
        channelId: s(r.channel_id),
        state,
        phase: state === 'running' ? s(r.status) : null,
        reason: state === 'waiting' ? 'budget' : failure(state, r.error),
        // The row counts presses of Retry, not deliveries
        run: s(r.attempts),
        attempt: state === 'queued' || state === 'waiting' ? 0 : 1,
        progress: state === 'running' ? percent(r.progress_done, r.progress_total) : null,
        ...times(r, at),
        costMicros: usd(r.cost_usd),
        ref: { jobId: id },
      };
    },
    retry: (ref) => api('/internal/captions/jobs/retry', { jobId: ref.jobId }),
    cancel: ['queued', 'waiting', 'running', 'retrying'],
  },
  short_run: {
    db: 'search',
    removed: 'erase',
    read: (r, id, at) => {
      const cancelled = r.status === 'failed' && r.error === 'cancelled';
      const state = cancelled ? 'cancelled' : to({ waiting_captions: 'waiting', waiting_audio: 'waiting', analyzing: 'running', ready: 'succeeded', failed: 'failed' }, r.status);
      return {
        pipeline: 'shorts',
        kind: 'short-suggest',
        item: { kind: 'video', id: String(r.video_id) },
        channelId: s(r.channel_id),
        state,
        reason: state === 'waiting' ? s(r.status) : failure(state, r.error),
        run: s(r.round),
        attempt: n(r.attempt),
        ...times(r, at),
        finishedAt: jobTime(r.completed_at),
        costMicros: Math.round(n(r.neurons_used) * MICROS_PER_NEURON),
        ref: { runId: id },
      };
    },
    retry: (ref) => api('/internal/shorts/runs/retry', { runId: ref.runId }),
    cancel: ['queued', 'waiting', 'running', 'retrying'],
  },
  short_extract: {
    db: 'search',
    removed: 'erase',
    read: (r, id, at) => {
      const state = to({ queued: 'queued', rendering: 'running', processing: 'running', ready: 'succeeded', failed: 'failed', cancelled: 'cancelled' }, r.status);
      return {
        pipeline: 'shorts',
        kind: 'short-extract',
        item: { kind: 'video', id: s(r.target_video_id) ?? String(r.source_video_id) },
        channelId: s(r.channel_id),
        state,
        phase: state === 'running' ? s(r.status) : null,
        reason: failure(state, r.error),
        // Each press of Retry renders again under its own id
        run: s(r.run_id),
        attempt: state === 'queued' ? 0 : 1,
        progress: state === 'running' ? Math.round(n(r.progress)) : null,
        ...times(r, at),
        ref: { extractId: id },
      };
    },
    retry: (ref) => api('/internal/shorts/extracts/retry', { extractId: ref.extractId }),
    cancel: ['queued', 'running', 'retrying'],
  },
  youtube: {
    db: 'search',
    removed: 'erase',
    read: (r, id, at) => {
      const state = to({ listing: 'running', ready: 'waiting', importing: 'running', finished: 'succeeded', cancelled: 'cancelled', failed: 'failed' }, r.status);
      return { pipeline: 'imports', kind: 'youtube-import', item: { kind: 'channel', id: String(r.channel_id) }, channelId: s(r.channel_id), state, phase: state === 'running' ? s(r.status) : null, reason: state === 'waiting' ? 'needs_a_choice' : failure(state, r.error), ...times(r, at), ref: { importId: id } };
    },
    // Listing restarts from its first page, as the Errors page's Retry does
    retry: (ref) => api('/internal/youtube-import/retry', { kind: 'yt-list', importId: ref.importId, phase: 'videos' }),
  },
  pull: {
    db: 'search',
    removed: 'erase',
    read: (r, id, at) => {
      const state = to({ queued: 'queued', pulling: 'running', done: 'succeeded', failed: 'failed' }, r.status);
      return { pipeline: 'imports', kind: 'url-pull', item: { kind: 'video', id }, channelId: s(r.channel_id), state, reason: failure(state, r.error_code ?? 'unknown'), attempt: n(r.attempts), progress: state === 'running' ? percent(r.stored, r.bytes) : null, ...times(r, at) };
    },
  },
  social_post: {
    db: 'search',
    removed: 'erase',
    read: (r, id, at) => {
      // An X post waiting for room under the month's cap stays queued (Studio says "Waiting"); here it waits, with why
      const capped = r.last_error === 'x_budget_reached' && (r.status === 'queued' || r.status === 'blocked');
      const state: JobState = capped ? 'waiting' : to({ queued: 'queued', sending: 'running', sent: 'succeeded', failed: 'failed', blocked: 'failed', cancelled: 'cancelled' }, r.status);
      return { pipeline: 'social', kind: 'social-post', item: socialItem(r), channelId: s(r.channel_id), state, reason: failure(state, r.last_error) ?? (r.status === 'blocked' ? 'refused' : null), attempt: n(r.attempts), ...times(r, at), finishedAt: jobTime(r.sent_at), costMicros: n(r.cost_micros), ref: { kind: 'post', deliveryId: id } };
    },
    retry: (ref) => api('/internal/social/deliveries/retry', { kind: ref.kind, deliveryId: ref.deliveryId }),
  },
  social_webhook: {
    db: 'search',
    removed: 'erase',
    read: (r, id, at) => {
      const state = to({ queued: 'queued', sending: 'running', sent: 'succeeded', failed: 'failed', cancelled: 'cancelled' }, r.status);
      return { pipeline: 'social', kind: 'social-webhook', item: socialItem(r), channelId: s(r.channel_id), state, reason: failure(state, r.last_error), attempt: n(r.attempts), ...times(r, at), ref: { kind: 'webhook', deliveryId: id } };
    },
    retry: (ref) => api('/internal/social/deliveries/retry', { kind: ref.kind, deliveryId: ref.deliveryId }),
  },
  account_event: {
    db: 'search',
    removed: 'keep',
    read: (r, id, at) => {
      const state = to({ received: 'queued', applied: 'succeeded', ignored: 'skipped', failed: 'failed' }, r.status);
      // Whose account it was stays with the source
      return { pipeline: 'events', kind: 'account-event', state, phase: s(r.type), reason: failure(state, r.error), createdAt: jobTime(r.received_at) ?? at, updatedAt: at, finishedAt: jobTime(r.settled_at), ref: { jti: id } };
    },
    retry: (ref) => api('/internal/account-events/retry', { jti: ref.jti }),
  },
  index_repair: {
    db: 'search',
    // A repaired object leaves the table
    removed: 'done',
    read: (r, _id, at) => {
      const state: JobState = r.status === 'failed' ? 'failed' : n(r.attempts) > 0 ? 'retrying' : 'queued';
      return { pipeline: 'events', kind: 'index-repair', item: { kind: String(r.entity), id: String(r.object_id) }, channelId: r.entity === 'channel' ? s(r.object_id) : null, state, reason: failure(state, r.last_error ?? r.reason), attempt: n(r.attempts), ...times(r, at), nextRunAt: state === 'failed' ? null : jobTime(r.next_attempt_at) };
    },
  },
  category: {
    db: 'search',
    removed: 'erase',
    read: (r, id, at) => {
      const state = to({ pending: 'queued', done: 'succeeded', failed: 'failed', budget: 'waiting', disabled: 'skipped', empty: 'skipped' }, r.status);
      return { pipeline: 'review', kind: 'category', item: r.subject_type === 'video' ? { kind: 'video', id } : null, channelId: s(r.channel_id), state, reason: r.status === 'budget' ? 'budget' : r.status === 'disabled' ? 'turned_off' : r.status === 'empty' ? 'nothing_to_read' : failure(state, r.last_error), attempt: n(r.attempts), ...times(r, at) };
    },
  },

  // ── REPORTS_DB ────────────────────────────────────────────────────────
  release_note: {
    db: 'reports',
    removed: 'keep',
    read: (r, id, at) => {
      const state = to({ queued: 'queued', running: 'running', retrying: 'retrying', succeeded: 'succeeded', failed: 'failed' }, r.state);
      return { pipeline: 'notes', kind: 'release-index', item: s(r.tag) ? { kind: 'release', id: `${s(r.repo) ?? ''}@${String(r.tag)}` } : null, state, reason: failure(state, r.reason), attempt: n(r.attempt), createdAt: at, updatedAt: jobTime(r.updated_at) ?? at, nextRunAt: jobTime(r.retry_at), ref: { id } };
    },
    retry: (ref) => builtin('release-notes-index', { id: ref.id! }),
  },
  purge: {
    db: 'reports',
    removed: 'keep',
    read: (r, _id, at) => {
      const state = to({ queued: 'queued', running: 'running', succeeded: 'succeeded', failed: 'failed' }, r.status);
      return { pipeline: 'admin', kind: 'retention-purge', state, phase: s(r.step), reason: failure(state, r.error), progress: state === 'running' ? percent(r.steps_done, r.steps_total) : null, ...times(r, at) };
    },
  },
  newsletter: {
    db: 'reports',
    removed: 'keep',
    read: (r, id, at) => {
      // Back to a draft after Send: the send could not be queued
      const state: JobState = r.status === 'sent' ? 'succeeded' : r.status === 'draft' ? 'failed' : s(r.fanned_out_at) ? 'running' : 'queued';
      return { pipeline: 'mail', kind: 'newsletter', item: { kind: 'newsletter', id }, state, reason: state === 'failed' ? 'not_queued' : null, ...times(r, at, r.send_started_at ?? r.updated_at), run: s(r.send_started_at), ref: { kind: 'issue', id } };
    },
  },
  newsletter_mail: {
    db: 'reports',
    removed: 'keep',
    read: (r, id, at) => mail('newsletter-mail', n(r.failing) ? 'failed' : 'sent', r.error, { updated_at: r.updated_at }, at, { item: { kind: 'newsletter', id }, ref: { kind: 'issue', id } }),
    retry: (ref) => builtin('newsletter-email', { kind: ref.kind!, id: ref.id! }),
  },
  contact_notify: {
    db: 'reports',
    removed: 'erase',
    read: (r, id, at) => mail('contact-notify', r.status, r.error, r, at, { item: { kind: 'contact', id }, ref: { id, kind: 'notify' } }),
    retry: (ref) => builtin('contact-email', { id: ref.id!, kind: ref.kind! }),
  },
  contact_ack: {
    db: 'reports',
    removed: 'erase',
    read: (r, id, at) => mail('contact-ack', r.status, r.error, r, at, { item: { kind: 'contact', id }, ref: { id, kind: 'ack' } }),
    retry: (ref) => builtin('contact-email', { id: ref.id!, kind: ref.kind! }),
  },
  contact_reply: {
    db: 'reports',
    removed: 'erase',
    read: (r, id, at) => mail('contact-reply', r.status, r.error, r, at, { item: { kind: 'contact', id: String(r.message_id) }, ref: { id: String(r.message_id), kind: 'reply', noteId: id } }),
    retry: (ref) => builtin('contact-email', { id: ref.id!, kind: ref.kind!, noteId: ref.noteId! }),
  },
  review: {
    db: 'reports',
    removed: 'erase',
    read: (r, _id, at) => {
      // A decision, whatever it says, is the check's success. A check that could not run went to a person instead
      const state: JobState = r.status === 'checking' ? 'running' : r.hold_cause === 'check_failed' ? 'failed' : r.hold_cause === 'budget' ? 'skipped' : 'succeeded';
      return { pipeline: 'review', kind: 'review-scan', scope: n(r.escalate) ? 'super' : 'admin', item: { kind: String(r.subject_type), id: String(r.subject_id) }, channelId: s(r.channel_id), state, reason: state === 'failed' ? 'check_failed' : state === 'skipped' ? 'budget' : null, attempt: 1, ...times(r, at), finishedAt: jobTime(r.checked_at), costMicros: usd(r.cost_usd) };
    },
  },
  auth_request: {
    db: 'reports',
    removed: 'erase',
    read: (r, id, at) => {
      const state = to({ sending: 'running', sent: 'succeeded', failed: 'failed' }, r.status);
      return { pipeline: 'review', kind: 'auth-request', item: { kind: 'auth-request', id }, state, reason: failure(state, r.error), attempt: n(r.attempts), ...times(r, at) };
    },
  },
  import_file: {
    db: 'reports',
    removed: 'erase',
    read: (r, _id, at) => {
      const state = to({ initiated: 'running', uploaded: 'succeeded', failed: 'failed' }, r.state);
      return { pipeline: 'imports', kind: 'import-file', item: s(r.video_id) ? { kind: 'video', id: String(r.video_id) } : { kind: 'import', id: String(r.batch_id) }, channelId: s(r.channel_id), state, reason: failure(state, r.error), ...times(r, at) };
    },
  },

  // ── COSTS_DB ──────────────────────────────────────────────────────────
  cost: {
    db: 'costs',
    removed: 'keep',
    read: (r, _id, at) => {
      const state = to({ queued: 'queued', running: 'running', retrying: 'retrying', ok: 'succeeded', skipped: 'skipped', failed: 'failed' }, r.status);
      return { pipeline: 'cost', kind: 'cost-collect', phase: s(r.job), state, reason: failure(state, r.detail), attempt: n(r.attempts), progress: state === 'running' ? percent(r.done, r.total) : null, ...times(r, at, r.queued_at), ref: { job: String(r.job), at: String(r.queued_at), ...(s(r.day) ? { day: String(r.day) } : {}) } };
    },
    retry: (ref) => builtin('cost-job', { job: ref.job!, at: ref.at!, ...(ref.day ? { day: ref.day } : {}) }),
  },
  cost_mail: {
    db: 'costs',
    removed: 'keep',
    read: (r, _id, at) => mail('cost-mail', r.status, r.error, r, at, { ref: { fingerprint: String(r.fingerprint), userId: String(r.user_id) } }),
    retry: (ref) => builtin('cost-alert-email', { fingerprint: ref.fingerprint!, userId: ref.userId! }),
  },

  // ── STATUS_DB ─────────────────────────────────────────────────────────
  probe: {
    db: 'status',
    removed: 'keep',
    read: (r, id, at) => {
      // Reading "down" is a check that worked; only one that could not read is a fault
      const blind = r.raw === 'unknown';
      const when = jobTime(r.checked_at) ?? at;
      return { pipeline: 'checks', kind: 'probe', item: { kind: 'component', id }, state: blind ? 'failed' : 'succeeded', phase: s(r.state), reason: blind ? 'no_reading' : null, run: s(r.checked_at), attempt: 1, createdAt: when, updatedAt: when, finishedAt: when };
    },
  },
  incident: {
    db: 'status',
    removed: 'keep',
    read: (r, id, at) => ({ pipeline: 'mail', kind: 'incident-fanout', item: { kind: 'incident', id: String(r.incident_id) }, state: s(r.fanned_out_at) ? 'succeeded' : 'queued', ...times(r, at), finishedAt: jobTime(r.fanned_out_at), ref: { id } }),
  },
  incident_mail: {
    db: 'status',
    removed: 'keep',
    read: (r, id, at) => mail('incident-mail', n(r.failing) ? 'failed' : 'sent', r.error, { updated_at: r.updated_at }, at, { item: { kind: 'incident', id: s(r.incident_id) ?? id }, ref: { id } }),
    retry: (ref) => builtin('status-notify', { id: ref.id! }),
  },

  // ── Workers without a job row ─────────────────────────────────────────
  dub_track: { db: null, retry: (ref) => api('/internal/audio-tracks/retry', { videoId: ref.videoId, trackId: ref.trackId }) },
  dub_package: { db: null, retry: (ref) => api('/internal/audio-tracks/retry', { videoId: ref.videoId }) },
  publish: { db: null, retry: (ref) => ({ kind: 'service', service: 'scheduler', path: '/failed/retry', body: { videoId: ref.videoId, scheduledPublishDate: ref.scheduledPublishDate } }) },
  app_index: { db: null },
  // A replay where its message can be sent again, else the video's own Transcode again
  dead_letter: { db: null, retry: (ref) => (ref.id ? { kind: 'service', service: 'processor', path: '/dlq/replay', body: { id: ref.id } } : ref.videoId ? api('/internal/media/retry', { videoId: ref.videoId, onlyFailed: true }) : null) },
} as const satisfies Readonly<Record<string, JobSource>>;

export type JobSourceName = keyof typeof JOB_SOURCES;
export const jobSource = (src: string): JobSource | undefined => (Object.prototype.hasOwnProperty.call(JOB_SOURCES, src) ? (JOB_SOURCES as Readonly<Record<string, JobSource>>)[src] : undefined);

function socialItem(r: JobRow): { kind: string; id: string } {
  const event = String(r.event ?? '');
  return { kind: /live/.test(event) ? 'live' : /post/.test(event) ? 'post' : 'video', id: String(r.entity_id) };
}

/** One outbox row as a job; null when the source is unknown, the row is unreadable or it is no job. */
export function readJobRow(src: string, id: string, snap: string, at: number): JobSnapshot | null {
  const source = jobSource(src);
  if (!source?.read) return null;
  let row: unknown;
  try {
    row = JSON.parse(snap);
  } catch {
    return null;
  }
  if (!row || typeof row !== 'object') return null;
  const job = source.read(row as JobRow, id, at);
  return job && { id: `${src}:${id}`, src, ...job };
}

const refOf = (head: Pick<JobHead, 'ref'>): Record<string, string> => {
  try {
    const v: unknown = head.ref ? JSON.parse(head.ref) : {};
    return v && typeof v === 'object' ? (v as Record<string, string>) : {};
  } catch {
    return {};
  }
};

/** What Retry of this job would call, whatever state it is in; null when it cannot be retried from here. */
export const jobRetryCall = (head: Pick<JobHead, 'src' | 'ref' | 'kind'>): NeedsActionRetry | null => jobSource(head.src)?.retry?.(refOf(head), head) ?? null;
/** True in the states Retry is for: a failure, a dead letter kept for it, and a cancel the source can undo */
export const jobMayRetry = (head: Pick<JobHead, 'src' | 'state'>): boolean =>
  head.state === 'failed' || (head.state === 'dlq' && head.src === 'dead_letter') || (head.state === 'cancelled' && !!jobSource(head.src)?.retryCancelled);
/** The retry this job would run now, or null when there is none */
export const jobRetrySpec = (head: Pick<JobHead, 'src' | 'state' | 'ref' | 'kind'>): NeedsActionRetry | null => (jobMayRetry(head) ? jobRetryCall(head) : null);
/** True when the source has a Cancel at all */
export const jobHasCancel = (src: string): boolean => !!jobSource(src)?.cancel;
export const jobRef = refOf;
export const jobMayCancel = (head: Pick<JobHead, 'src' | 'state'>): boolean => !!(jobSource(head.src)?.cancel as readonly JobState[] | undefined)?.includes(head.state);
