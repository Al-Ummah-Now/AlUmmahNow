/**
 * The version of a video with only the women blurred (`womenBlur.blurred`, blur-women.ts), made by a job of its own after the check
 * (docs/features/blur-women.md §Making the blurred version). The message only names the job. What is to be made is asked when
 * the work begins, so it is never an encode that was replaced meanwhile.
 */
import { isAudioMasterFile, isAudioPackageTrack, type AudioPackageTrack } from './audio-tracks';
import { isMediaRev, isMediaVideoId, type MediaAccess } from './media-delivery';

export interface WomenJobMessage {
  kind: 'blur_women';
  videoId: string;
  jobId: string;
  /** Nobody wants this job any more: what runs of it is stopped */
  stop?: true;
}

const JOB_ID = /^[A-Za-z0-9-]{8,64}$/;

export function isWomenJobMessage(body: unknown): body is WomenJobMessage {
  const b = body as Partial<WomenJobMessage> | null;
  return !!b && b.kind === 'blur_women' && typeof b.videoId === 'string' && isMediaVideoId(b.videoId) && typeof b.jobId === 'string' && JOB_ID.test(b.jobId);
}

/** Container seconds of a check: to start and fetch the file, and the least that was measured for a second of video */
export const CHECK_START_SECONDS = 600;
export const CHECK_LEAST_A_SECOND = 3;
/** The longest video whose check can end within `checkSeconds` of container time. A longer one is not checked by itself (`long`) */
export const longestToCheck = (checkSeconds: number): number => Math.max(0, Math.floor((checkSeconds - CHECK_START_SECONDS) / CHECK_LEAST_A_SECOND));
/** The longest a try may take. Measured, with reading and writing left out: a minute of video takes up to about half a minute on four processors. */
export const womenMaxSeconds = (durationSeconds: number): number => Math.min(12 * 3600, 300 + Math.ceil(durationSeconds));
/** A try is seen to be over at the next look, and stopping takes a moment: reserved as well */
export const WOMEN_MARGIN_SECONDS = 60;
/** What the check of a video kept of the spending limit for the making of its blurred version */
export const womenHold = (videoId: string): string => `women-of:${videoId}`;

/** What api-videos answers when the work begins. The files always go to the private folder `rev`; api-videos moves them. */
export interface WomenWork {
  rev: string;
  source: { rev: string; access: MediaAccess };
  durationSeconds: number;
  /** Where the women are and when, a file of the private bucket (womenPlacesKey) */
  places: string;
  /** Separate sound tracks to put beside it, from the clear version's master `of` */
  audio?: { of: string; tracks: AudioPackageTrack[] };
}

/** Beside the video's renditions, so it goes with the video; no address is ever signed for it, as `places` is no rendition. */
export const womenPlacesKey = (videoId: string, rev: string): string => `priv/${videoId}/places/${rev}.json`;
const PLACES = /^priv\/[A-Za-z0-9_-]{1,80}\/places\/[a-z0-9]{1,32}\.json$/;

/** Who is blurred and where: a track has its looks (`at` in ms, `box` as left, top, right, bottom from 0 to 1). */
export interface WomenPlaces {
  tracks: { at: number[]; box: number[][]; blur: boolean[] }[];
}

export function womenWorkOf(body: unknown): WomenWork | null {
  const w = body as Partial<WomenWork> | null;
  if (!w || typeof w.rev !== 'string' || !isMediaRev(w.rev) || !w.source || !isMediaRev(w.source.rev) || w.source.rev === w.rev) return null;
  if ((w.source.access !== 'pub' && w.source.access !== 'priv') || typeof w.durationSeconds !== 'number' || !(w.durationSeconds > 0) || typeof w.places !== 'string' || !PLACES.test(w.places)) return null;
  const { audio } = w;
  if (audio !== undefined && !(audio && isAudioMasterFile(audio.of) && Array.isArray(audio.tracks) && audio.tracks.length > 0 && audio.tracks.every(isAudioPackageTrack))) return null;
  return {
    rev: w.rev,
    source: { rev: w.source.rev, access: w.source.access },
    durationSeconds: w.durationSeconds,
    places: w.places,
    ...(audio ? { audio: { of: audio.of, tracks: audio.tracks.map(({ id, language, label, kind, isDefault }) => ({ id, language, label, kind, isDefault })) } } : {}),
  };
}

/** The error of a job that had to stop for uploads on so many days: it is given up until somebody asks for it again. */
export const WOMEN_STOPPED = 'uploads needed its place on three days';
/** The error of a try that ran for as long as it may: another one would end the same. */
export const WOMEN_TOO_LONG = 'it took longer than it may';
/** How the job ended. `limit`: no try, and again tomorrow: the month's money is used up, uploads needed its containers, or it is not wanted for now (the trash). `final`: another try would end the same. `working`: it was sent again, and is under way. */
export type WomenReport = { videoId: string; jobId: string; /** The folder it wrote to, once it was told one */ rev?: string } & ({ type: 'ready'; /** The separate sound tracks are in it */ audio?: true } | { type: 'failed'; error: string; limit?: boolean; final?: boolean } | { type: 'working' });
