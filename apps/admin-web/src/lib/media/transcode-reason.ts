/**
 * A stored transcode error ("stalled: no word from the transcoder for 192 min …", "container_stopped: …")
 * in the reader's language. The stored text is English and technical: pages show these words and keep
 * the raw text behind their Details. Shared by the Delivery page, the video page's R2 block and its
 * providers list.
 */
import { transcodeErrorReason, type TranscodeReason } from '@al-ummah/shared-types';
import type { MessageKey, Translator } from '@/i18n/translate';

export const REASON_LABEL: Record<TranscodeReason, MessageKey> = {
  container_start_failed: 'transcodeTroubleshoot.reasons.container_start_failed',
  capacity_full: 'transcodeTroubleshoot.reasons.capacity_full',
  container_refused: 'transcodeTroubleshoot.reasons.container_refused',
  source_not_ready: 'transcodeTroubleshoot.reasons.source_not_ready',
  source_missing: 'transcodeTroubleshoot.reasons.source_missing',
  launch_lost: 'transcodeTroubleshoot.reasons.launch_lost',
  container_stopped: 'transcodeTroubleshoot.reasons.container_stopped',
  container_restarted: 'transcodeTroubleshoot.reasons.container_restarted',
  attempt_timeout: 'transcodeTroubleshoot.reasons.attempt_timeout',
  container_silent: 'transcodeTroubleshoot.reasons.container_silent',
  no_video_stream: 'transcodeTroubleshoot.reasons.no_video_stream',
  source_changed: 'transcodeTroubleshoot.reasons.source_changed',
  colour_unsupported: 'transcodeTroubleshoot.reasons.colour_unsupported',
  too_long: 'transcodeTroubleshoot.reasons.too_long',
  encode_failed: 'transcodeTroubleshoot.reasons.encode_failed',
  upload_failed: 'transcodeTroubleshoot.reasons.upload_failed',
  cancelled: 'transcodeTroubleshoot.reasons.cancelled',
  start_failed: 'transcodeTroubleshoot.reasons.start_failed',
  stalled: 'transcodeTroubleshoot.reasons.stalled',
  unknown: 'transcodeTroubleshoot.reasons.unknown',
};

/** The localized line for a stored error; null when there is none. Unrecognised text reads "Unknown error". */
export function transcodeErrorText(raw: string | null | undefined, t: Translator): string | null {
  const reason = transcodeErrorReason(raw);
  return reason ? t(REASON_LABEL[reason]) : null;
}
