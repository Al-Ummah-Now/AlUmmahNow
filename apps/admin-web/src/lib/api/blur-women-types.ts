/** admin-api /api/blur-corrections shapes (api-videos lib/media/blur-lists.ts and blur-corrections.ts). */
export type BlurKind = 'picture' | 'video';
export type BlurFileList = 'failed' | 'waiting' | 'blurred';
export type BlurView = 'open' | BlurFileList | 'decided';
export type BlurDecision = 'keep' | 'show' | 'blur' | 'people';
export type BlurApplied = 'none' | 'due' | 'done' | 'waits' | 'moot' | 'failed';
/** Left, top, right, bottom, from 0 to 1 */
export type Box = [number, number, number, number];

interface BlurName {
  kind: BlurKind;
  subject: string;
  title: string | null;
  titleLocalized: Record<string, string> | null;
  pictureKind: string | null;
  channelName: string | null;
  ownerName: string | null;
  /** What everybody sees, never the clear picture */
  image: string | null;
}
export interface BlurCaseRow extends BlurName {
  id: string;
  waitingSince: number | null;
  decidedAt: number | null;
  decision: BlurDecision | null;
  applied: BlurApplied;
  /** How many say that nobody had to be blurred, and that a woman is not blurred; `blurAtMs`: the first place named */
  show: number;
  blur: number;
  blurAtMs: number | null;
  byOwner: boolean;
}
export interface BlurFileRow extends BlurName {
  at: number;
  reason: 'long' | 'check' | 'version' | 'stopped' | 'making' | null;
  seconds: number | null;
}
export interface BlurOverview {
  counts: Record<BlurView, number>;
  checked: number;
  hoursThisMonth: number;
  budget: { month: string; limit: number | null; spent: number; reachedAt: string | null } | null;
}
export interface BlurPerson {
  n: number;
  fromMs: number;
  toMs: number;
  atMs: number;
  box: Box;
  blurred: boolean;
}
export interface BlurMark {
  fromMs: number;
  toMs: number;
  box: Box;
}
/** What everybody sees of a video */
export interface BlurMedia {
  playUrl: string | null;
  videoUrl: string | null;
  sources?: { src: string }[];
}
export interface BlurCaseView extends BlurName {
  id: string;
  /** `file` is another one when the file was replaced, `encode` also when it was encoded again */
  file: string;
  encode: string;
  status: 'idle' | 'open' | 'decided';
  decision: BlurDecision | null;
  decidedAt: number | null;
  applied: BlurApplied;
  tellsOwner: boolean;
  version: number;
  shown: string;
  requests: { want: 'show' | 'blur'; owner: boolean; at: number; atMs: number | null }[];
  log: { action: string; actorId: string; actorName?: string | null; at: number }[];
  /** Of a video. Null: nothing plays, it is not public, or it could not be told */
  preview?: BlurMedia | null;
  /** `failed`: women were found, and their version could not be made */
  video?: { check: 'done' | 'waiting' | 'failed' | 'long'; failed: boolean; people: BlurPerson[]; marks: BlurMark[]; marginMs: number };
}
/** `reason`: why it was refused (blur-corrections.ts CorrectionProblem) */
export type BlurResult<T> = { ok: true; data: T } | { ok: false; status: number; reason: string | null };
export interface BlurLook {
  url?: string | null;
  playUrl?: string | null;
  sources?: { src: string }[];
}
