/**
 * The fully blurred version of a video (`womenBlur.veil`, blur-women.ts), made by a job of its own after the encode
 * (docs/features/blur-women.md §The fully blurred version): an upload neither waits for it nor fails with it.
 * The message only names the job. What is to be made is asked when the work begins, so it is never an encode that was
 * replaced meanwhile.
 */
import { isMediaRev, isMediaVideoId, type MediaAccess } from './media-delivery';

export interface VeilJobMessage {
  kind: 'blur_veil';
  videoId: string;
  jobId: string;
}

const JOB_ID = /^[A-Za-z0-9-]{8,64}$/;

export function isVeilJobMessage(body: unknown): body is VeilJobMessage {
  const b = body as Partial<VeilJobMessage> | null;
  return !!b && b.kind === 'blur_veil' && typeof b.videoId === 'string' && isMediaVideoId(b.videoId) && typeof b.jobId === 'string' && JOB_ID.test(b.jobId);
}

/** What api-videos answers when the work begins. The files always go to the private folder `rev`; api-videos moves them. */
export interface VeilWork {
  rev: string;
  source: { rev: string; access: MediaAccess };
  durationSeconds: number;
}

export function veilWorkOf(body: unknown): VeilWork | null {
  const w = body as Partial<VeilWork> | null;
  if (!w || typeof w.rev !== 'string' || !isMediaRev(w.rev) || !w.source || !isMediaRev(w.source.rev) || w.source.rev === w.rev) return null;
  if ((w.source.access !== 'pub' && w.source.access !== 'priv') || typeof w.durationSeconds !== 'number' || !(w.durationSeconds >= 0)) return null;
  return { rev: w.rev, source: { rev: w.source.rev, access: w.source.access }, durationSeconds: w.durationSeconds };
}

/** How the job ended. `limit`: the month's money is used up, so it never began. */
export type VeilReport = { videoId: string; jobId: string; /** The folder it wrote to, once it was told one */ rev?: string } & ({ type: 'ready' } | { type: 'failed'; error: string; limit?: boolean });
