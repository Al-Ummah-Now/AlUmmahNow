/** Dead letters on the jobs dashboard (docs/admin/JOBS-DASHBOARD.md): each is a job in state DLQ until it is replayed. */
import { MESSAGE_PIPELINES, type JobPipeline, type JobSnapshot } from '@al-ummah/shared-types';
import type { DeadLetterRecord } from './store';

/** The transcode queue carries caption audio, Shorts renders and dubs besides the videos themselves */
const transcodePipeline = (kind: string): JobPipeline => (/caption/.test(kind) ? 'captions' : /short/.test(kind) ? 'shorts' : /audio/.test(kind) ? 'dub' : 'media');
const pipelineOf = (r: DeadLetterRecord): JobPipeline => (r.source === 'transcode' ? transcodePipeline(r.type_name) : MESSAGE_PIPELINES[r.type_name as keyof typeof MESSAGE_PIPELINES] ?? 'events');

/** The video a dead-lettered transcode queue message was for */
export function transcodeVideoOf(r: Pick<DeadLetterRecord, 'source' | 'body_json'>): string | null {
  const id = r.source === 'transcode' ? r.body_json.match(/"videoId":"([A-Za-z0-9_-]{1,64})"/)?.[1] : undefined;
  return id ?? null;
}

/** True when POST /dlq/replay would take it */
export const replayable = (r: DeadLetterRecord): boolean => r.source === 'videos' && !r.body_truncated && !r.ids_hashed && r.message_type !== null && !!r.message_id;

/** The job of one dead letter; null for those another page already counts as failed (Contact us emails). */
export function deadLetterJob(r: DeadLetterRecord, now: number, replayed = false): JobSnapshot | null {
  const videoId = transcodeVideoOf(r);
  if (r.type_name === 'contact_mail') return null;
  return {
    id: `dead_letter:${r.id}`,
    src: 'dead_letter',
    pipeline: pipelineOf(r),
    kind: 'dead-letter',
    phase: r.type_name.slice(0, 60),
    item: videoId ? { kind: 'video', id: videoId } : null,
    // Replayed: closed, neither a success nor a failure. Its message starts over as its own work
    state: replayed ? 'skipped' : 'dlq',
    reason: replayed ? 'replayed' : 'gave_up',
    attempt: 1,
    createdAt: r.received_at,
    updatedAt: now,
    finishedAt: now,
    ref: replayable(r) ? { id: r.id } : r.type_name === 'transcode' && videoId ? { videoId } : {},
  };
}
