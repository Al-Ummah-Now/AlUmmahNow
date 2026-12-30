import './zod-setup.ts';
import * as z from 'zod';
import { studioTitleSchema } from './studio-edl.ts';

const recordId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/);
export const STUDIO_EXPORT_MAX_DURATION_MS = 6 * 60 * 60 * 1000;
export const STUDIO_EXPORT_MAX_FPS = 120;
export const STUDIO_EXPORT_HEARTBEAT_MS = 10 * 60 * 1000;

export const studioRenderJobSchema = z.strictObject({
  kind: z.literal('studio_export'),
  videoId: recordId,
  exportId: z.uuid(),
  runId: z.uuid().optional(),
});
export type StudioRenderJob = z.infer<typeof studioRenderJobSchema>;

export const studioSourceChoice = z.union([z.literal('original'), z.uuid()]);
const renderSource = z.strictObject({ videoId: recordId, choice: studioSourceChoice.optional() });
const renderClip = z.strictObject({
  source: z.number().int().nonnegative(),
  inMs: z.number().int().nonnegative(),
  outMs: z.number().int().positive(),
  timelineStartMs: z.number().int().nonnegative(),
  durationMs: z.number().int().positive(),
  speed: z.number().min(0.25).max(4),
  volume: z.number().min(0).max(4),
});

/**
 * How a Short reframes its source (AUN-SHORTS-EXTRACT SE4/SE5). Omitted: the export letterboxes
 * into width × height as before.
 * - `crop`: a window of `aspect` panned across the source by `cropX` (0 = left edge, 1 = right edge)
 * - `blur_fit`: the whole frame fitted over a blurred, dimmed, zoomed copy of itself
 * - `original`: the source's own framing, only resized down to fit
 * The output is never upscaled above the source: a smaller source gives a smaller frame of the same aspect.
 */
export const STUDIO_REFRAME_MODES = ['crop', 'blur_fit', 'original'] as const;
export const STUDIO_REFRAME_ASPECTS = ['9:16', '1:1'] as const;
export const studioReframeSchema = z.strictObject({
  mode: z.enum(STUDIO_REFRAME_MODES),
  aspect: z.enum(STUDIO_REFRAME_ASPECTS).optional(),
  cropX: z.number().min(0).max(1).optional(),
});
export type StudioReframe = z.infer<typeof studioReframeSchema>;
/** Where `crop` sits when `cropX` is not given: the middle of the source. */
export const STUDIO_REFRAME_DEFAULT_CROP_X = 0.5;

export const studioExportSpecSchema = z.strictObject({
  width: z.number().int().positive().max(3840),
  height: z.number().int().positive().max(3840),
  fps: z.number().positive().max(STUDIO_EXPORT_MAX_FPS),
  durationMs: z.number().int().positive().max(STUDIO_EXPORT_MAX_DURATION_MS),
  runId: z.uuid().optional(),
  supersedes: z.array(z.uuid().nullable()).optional(),
  titles: z.array(studioTitleSchema).max(100),
  sources: z.array(renderSource).max(32).optional(),
  clips: z.array(renderClip).max(100).optional(),
  captionTimingReview: z.boolean().optional(),
  decor: z.strictObject({
    template: z.enum(['bar', 'box', 'minimal']),
    side: z.enum(['start', 'center', 'end']),
    accent: color,
    logo: z.boolean(),
  }),
  reframe: studioReframeSchema.optional(),
});
export type StudioExportSpec = z.infer<typeof studioExportSpecSchema>;

export const studioExportPrefix = (videoId: string, exportId: string) => `studio-edits/${videoId}/exports/${exportId}/`;
export const studioExportSpecKey = (videoId: string, exportId: string) => `${studioExportPrefix(videoId, exportId)}spec.json`;
export const studioExportFileKey = (videoId: string, exportId: string) => `${studioExportPrefix(videoId, exportId)}video.mp4`;
export const studioExportFailureKey = (videoId: string, exportId: string, runId?: string) =>
  `${studioExportPrefix(videoId, exportId)}${runId ? `runs/${runId}/` : ''}failed.json`;
export const studioExportHeartbeatKey = (videoId: string, exportId: string, runId?: string) =>
  `${studioExportPrefix(videoId, exportId)}${runId ? `runs/${runId}/` : ''}heartbeat.json`;
export const studioExportLogoKey = (videoId: string, exportId: string) => `${studioExportPrefix(videoId, exportId)}logo`;

/** Exports of one channel that may render at once; the others wait in line and start by themselves. */
export const STUDIO_EXPORTS_PER_CHANNEL = 3;
/** Custom metadata of an export's spec: the channel in whose line it waits. A cut Short has none (it has its own limit). */
export const STUDIO_EXPORT_LINE = 'line';
/** Beside it: when this version of the edit was saved (its `updatedAtMs`, which only grows from save to save). */
export const STUDIO_EXPORT_ORDER = 'order';
/** `{ exportId, order }`: the latest version of this video's edit that was exported. An earlier one that still waits gives way to it. */
export const studioNewestExportKey = (videoId: string) => `studio-edits/${videoId}/newest-export.json`;
/** Written when an export gave way before it started: `{ by }`, the export that stands in for it. */
export const studioExportReplacedKey = (videoId: string, exportId: string) => `${studioExportPrefix(videoId, exportId)}replaced.json`;

export const studioOriginalKey = (videoId: string) => `studio-edits/${videoId}/original`;
export type StudioSourceChoice = z.infer<typeof studioSourceChoice>;
export const studioSourceKey = (videoId: string, choice: StudioSourceChoice) =>
  choice === 'original' ? studioOriginalKey(videoId) : studioExportFileKey(videoId, choice);

export interface StudioMediaState {
  /** Source for the currently published media, once an edit or restore has processed. */
  active?: StudioSourceChoice;
  /** The source the in-flight media job is processing, while prior playback remains available. */
  pending?: { choice: StudioSourceChoice; jobId: string; captionTimingReview?: boolean };
  captionTimingReview?: boolean;
}
