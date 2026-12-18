/**
 * Shorts suggestions (AUN-SHORTS-SUGGEST §6): a video's audio profile, computed once per media
 * revision by the media container in one audio-only FFmpeg pass and kept in MEDIA_PRIVATE at
 * `shorts-audio/<videoId>/<rev>/profile.v1.json`. The suggester reads it to place Shorts on
 * pauses and emphasis.
 */
import { isMediaRev } from './media-delivery';

export const SHORTS_AUDIO_PREFIX = 'shorts-audio/';
/** Everything of one revision's profile (deleted with the video or when the revision changes). */
export const shortsAudioPrefix = (videoId: string, rev: string) => `${SHORTS_AUDIO_PREFIX}${videoId}/${rev}/`;
export const SHORTS_AUDIO_PROFILE_FILE = 'profile.v1.json';
export const shortsAudioProfileKey = (videoId: string, rev: string) => `${shortsAudioPrefix(videoId, rev)}${SHORTS_AUDIO_PROFILE_FILE}`;

/**
 * api-videos → media (TRANSCODE_QUEUE): profile a video's audio. The media worker reads the
 * cheapest audio it has (the revision's review audio chunks, else the kept original or Bunny's
 * source), writes `<out>profile.v1.json` and reports to api-videos
 * `POST /internal/shorts/jobs/:jobId/audio-profile` (AudioProfileReport).
 */
export interface AudioProfileJobMessage {
  kind: 'audio_profile';
  jobId: string;
  videoId: string;
  /** The media revision the profile is for (the review audio and the key follow it) */
  rev: string;
  /** `shorts-audio/<videoId>/<rev>/` */
  out: string;
  queuedAt: string;
}

/** A pause in the speech (silencedetect, re-derived for quiet recordings), seconds from the start. */
export interface AudioProfilePause {
  startSec: number;
  endSec: number;
  durationSec: number;
}

/** A run of seconds clearly louder than the minute around them (emphasis, a raised voice, a takbir). */
export interface AudioProfilePeak {
  startSec: number;
  endSec: number;
  /** The highest loudness z-score in the run (against a rolling 60 s median) */
  zScore: number;
  /** The loudest second in the run, LUFS (momentary) */
  peakDb: number;
}

/** `profile.v1.json`. Numbers are rounded to 0.1 dB and 1 ms so an hour stays a few tens of KB. */
export interface AudioProfile {
  v: 1;
  videoId: string;
  rev: string;
  /** Which audio was read: the review chunks or the source itself */
  source: 'review' | 'original';
  durationSec: number;
  /** Momentary loudness (EBU R128 M) per second, LUFS, floored at -70 */
  loudnessPerSec: number[];
  /** RMS level per second, dBFS, floored at -90 */
  rmsDbPerSec: number[];
  /** The level below which a second is a pause in this recording (20th percentile of the RMS − 6 dB) */
  speechFloorDb: number;
  pauses: AudioProfilePause[];
  peaks: AudioProfilePeak[];
  stats: { medianLufs: number; speechRatio: number };
  createdAt: string;
}

/** The media worker's report (POST /internal/shorts/jobs/:jobId/audio-profile). */
export type AudioProfileReport =
  | { ok: true; profileKey: string; source: AudioProfile['source']; durationSec: number; ms: number }
  | { ok: false; error: string; retryable: boolean };

const SAFE_JOB_ID = /^[A-Za-z0-9-]{8,64}$/;
const SAFE_VIDEO_ID = /^[A-Za-z0-9_-]{1,80}$/;

export function isAudioProfileJobMessage(value: unknown): value is AudioProfileJobMessage {
  const m = value as Partial<AudioProfileJobMessage> | null;
  return (
    !!m &&
    m.kind === 'audio_profile' &&
    typeof m.jobId === 'string' &&
    SAFE_JOB_ID.test(m.jobId) &&
    typeof m.videoId === 'string' &&
    SAFE_VIDEO_ID.test(m.videoId) &&
    typeof m.rev === 'string' &&
    isMediaRev(m.rev) &&
    m.out === shortsAudioPrefix(m.videoId, m.rev) &&
    typeof m.queuedAt === 'string'
  );
}
