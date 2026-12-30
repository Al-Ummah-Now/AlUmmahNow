/**
 * Pure helpers of the transcode troubleshooting panel (TranscodeTroubleshooting.tsx): which actions a
 * job offers, the words for each state, reason and Cloudflare problem, and the logs filter check.
 * Server and client safe; tested in test/transcode-troubleshoot.test.ts.
 */
import { formatBytes, formatDuration, formatDurationWords, numberFormat, sourceVerdict, TROUBLESHOOT_FILTER, type ExportWaitReason, type SourceVerdict, type TroubleshootSource, type TroubleshootApiError, type TroubleshootJob, type TroubleshootState, type TroubleshootStatus } from '@al-ummah/shared-types';
import type { MessageKey, Translator } from '@/i18n/translate';

export const TROUBLESHOOT_REFRESH_MS = 30_000;

export const STATE_LABEL: Record<TroubleshootState, MessageKey> = {
  queued: 'transcodeTroubleshoot.states.queued',
  start_retry: 'transcodeTroubleshoot.states.start_retry',
  running: 'transcodeTroubleshoot.states.running',
  waiting_retry: 'transcodeTroubleshoot.states.waiting_retry',
  failed: 'transcodeTroubleshoot.states.failed',
  cancelled: 'transcodeTroubleshoot.states.cancelled',
};

/** Chip colours; the words carry the state, never the colour alone. */
export const STATE_CHIP: Record<TroubleshootState, string> = {
  queued: 'bg-chip-pending-bg text-chip-pending-fg',
  start_retry: 'bg-danger-bg text-danger-fg',
  running: 'bg-chip-reviewing-bg text-chip-reviewing-fg',
  waiting_retry: 'bg-chip-pending-bg text-chip-pending-fg',
  failed: 'bg-danger-bg text-danger-fg',
  cancelled: 'bg-chip-dismissed-bg text-chip-dismissed-fg',
};

export const EXPORT_WAIT_LABEL: Record<ExportWaitReason, MessageKey> = {
  channel: 'transcodeTroubleshoot.exportWaits.channel',
  slots: 'transcodeTroubleshoot.exportWaits.slots',
  turn: 'transcodeTroubleshoot.exportWaits.turn',
};

export { REASON_LABEL } from '@/lib/media/transcode-reason';

export const API_ERROR_LABEL: Record<TroubleshootApiError, MessageKey> = {
  forbidden: 'transcodeTroubleshoot.errForbidden',
  not_found: 'transcodeTroubleshoot.errNotFound',
  rate_limited: 'transcodeTroubleshoot.errRateLimited',
  unavailable: 'transcodeTroubleshoot.errUnavailable',
};

export const SOURCE_VERDICT_LABEL: Record<SourceVerdict, MessageKey> = {
  has_video: 'transcodeTroubleshoot.source.hasVideo',
  audio_only: 'transcodeTroubleshoot.source.audioOnly',
  half_written: 'transcodeTroubleshoot.source.halfWritten',
  unreadable: 'transcodeTroubleshoot.source.unreadable',
};

const STREAM_LABEL: Record<NonNullable<TroubleshootSource['streams']>[number]['kind'], MessageKey> = {
  video: 'transcodeTroubleshoot.source.kinds.video',
  audio: 'transcodeTroubleshoot.source.kinds.audio',
  cover: 'transcodeTroubleshoot.source.kinds.cover',
  subtitle: 'transcodeTroubleshoot.source.kinds.subtitle',
  other: 'transcodeTroubleshoot.source.kinds.other',
};

/**
 * What a failed job's file is, in words: the verdict, then its size, length, streams and any empty
 * bytes. `isReason`: the verdict says why there is no video, so it stands in for the reason's own line.
 */
export function sourceLines(source: TroubleshootSource, reason: TroubleshootJob['reason'], t: Translator, locale: string): { verdict: string; isReason: boolean; details: string[] } {
  const verdict = sourceVerdict(source);
  const percent = numberFormat(locale, { style: 'percent', maximumFractionDigits: 1 });
  return {
    verdict: t(SOURCE_VERDICT_LABEL[verdict]),
    isReason: reason === 'no_video_stream' && verdict !== 'has_video',
    details: [
      formatBytes(locale as never, source.bytes),
      ...(source.durationSeconds ? [formatDuration(locale as never)(source.durationSeconds)] : []),
      // The codec names stay left to right inside Arabic text
      ...(source.streams ?? []).map((s) => t('transcodeTroubleshoot.source.stream', { kind: t(STREAM_LABEL[s.kind] ?? STREAM_LABEL.other), codec: `\u2068${s.codec}\u2069` })),
      ...(source.zeroStartPercent || source.zeroEndPercent ? [t('transcodeTroubleshoot.source.zeros', { start: percent.format(source.zeroStartPercent / 100), end: percent.format(source.zeroEndPercent / 100) })] : []),
    ],
  };
}

/**
 * A long video on several machines: its parts done, the machines at work, and how long the encode still
 * takes. The time is in words, to the whole minute from a minute up: "41:00" would read as a time of day.
 */
export function splitLines(split: NonNullable<TroubleshootJob['split']>, t: Translator, locale: string): string[] {
  return [
    t('transcodeTroubleshoot.splitParts', { done: split.done, total: split.total }),
    t('transcodeTroubleshoot.splitMachines', { n: split.machines }),
    ...(split.secondsLeft === null ? [] : [t('transcodeTroubleshoot.splitLeft', { time: formatDurationWords(locale as never, split.secondsLeft < 60 ? split.secondsLeft : Math.round(split.secondsLeft / 60) * 60) })]),
  ];
}

/** Retry now: anything not transcoding right now. Cancel: anything still going. */
export function jobActions(job: Pick<TroubleshootJob, 'state'>): { retry: boolean; cancel: boolean } {
  return {
    retry: job.state !== 'running',
    cancel: job.state === 'queued' || job.state === 'start_retry' || job.state === 'running' || job.state === 'waiting_retry',
  };
}

/** A logs filter the server will accept: empty, or a video / job id. */
export function filterProblem(value: string): boolean {
  const v = value.trim();
  return v !== '' && !TROUBLESHOOT_FILTER.test(v);
}

/** The "Right now" note above the figures: why Cloudflare details are missing, if they are. */
export function statusNote(status: TroubleshootStatus): MessageKey | null {
  if (status.token === 'missing') return 'transcodeTroubleshoot.noToken';
  if (status.token === 'unreadable') return 'transcodeTroubleshoot.unreadableToken';
  if (status.containers === null && status.queues === null) return 'transcodeTroubleshoot.notHere';
  return null;
}

/** Jobs of one video first (the ?video= link from the Errors page), then as api-videos sorted them. */
export function orderJobs(items: TroubleshootJob[], focus: string | null): TroubleshootJob[] {
  if (!focus) return items;
  return [...items.filter((j) => j.videoId === focus), ...items.filter((j) => j.videoId !== focus)];
}
