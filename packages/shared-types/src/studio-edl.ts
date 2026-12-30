import './zod-setup.ts';
import * as z from 'zod';

/** Core schemas/edl/v1.json. File paths are opaque to editing; the server resolves authorized source IDs separately. */
const id = z.string().min(1).max(128);
const milliseconds = z.number().int().nonnegative();
const positive = z.number().int().positive();
const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const locale = z.string().max(35).regex(/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/).refine((tag) => {
  try {
    new Intl.Locale(tag);
    return true;
  } catch {
    return false;
  }
});
const withoutNul = z.string().refine((value) => !value.includes('\0'));
const localized = z.record(locale, withoutNul).refine((text) => Object.keys(text).length <= 8);
const dimensions = { width: positive, height: positive, fps: z.number().positive() };
const audio = { sampleRate: positive, channels: positive };

export const studioTitleSchema = z.strictObject({
  id,
  startMs: milliseconds,
  durationMs: positive,
  text: localized.refine((text) => Object.values(text).some((line) => line.trim())),
  style: z.strictObject({
    fontFamily: z.string().trim().min(1).max(64).refine((value) => !value.includes('\0')),
    sizePt: z.number().positive(),
    color: hex,
    background: hex.optional(),
    position: z.enum(['top', 'center', 'lowerThird']),
  }),
});

const studioClipSchema = z.strictObject({
  id,
  sourceId: id,
  inMs: milliseconds,
  outMs: milliseconds,
  timelineStartMs: milliseconds,
  speed: z.number().min(0.25).max(4).optional(),
  volume: z.number().min(0).max(4).optional(),
});

const trackSchema = z.strictObject({
  id,
  kind: z.enum(['video', 'audio', 'title', 'caption']),
  name: z.string().optional(),
  muted: z.boolean().optional(),
  locked: z.boolean().optional(),
  burnIn: z.boolean().optional(),
  clips: z.array(studioClipSchema).optional(),
  titles: z.array(studioTitleSchema).optional(),
  captions: z.array(z.strictObject({
    id, startMs: milliseconds, endMs: milliseconds, text: withoutNul.min(1), locale,
  })).optional(),
});

export const studioEdlSchema = z.strictObject({
  schemaVersion: z.literal(1),
  id,
  metadata: z.strictObject({
    title: z.string(),
    description: localized.optional(),
    createdAtMs: z.number().int(),
    updatedAtMs: z.number().int(),
  }),
  settings: z.strictObject({ ...dimensions, ...audio }).refine(({ width, height }) => width % 2 === 0 && height % 2 === 0),
  sources: z.array(z.strictObject({
    id, path: z.string().min(1), durationMs: milliseconds,
    video: z.strictObject({ codec: z.string(), ...dimensions }).optional(),
    audio: z.strictObject({ codec: z.string(), ...audio }).optional(),
    keyframesMs: z.array(milliseconds).optional(),
  })).default([]),
  tracks: z.array(trackSchema).default([]),
  transitions: z.array(z.strictObject({
    id, kind: z.enum(['crossfade', 'dip_to_black']), fromClipId: id, toClipId: id, durationMs: positive,
  })).default([]),
  markers: z.array(z.strictObject({ id, timeMs: milliseconds, title: localized, chapter: z.boolean().optional() })).default([]),
}).superRefine((project, ctx) => {
  const allIds = [...project.sources.map((source) => source.id), ...project.markers.map((marker) => marker.id)];
  allIds.push(...project.transitions.map((transition) => transition.id));
  const sources = new Map(project.sources.map((source) => [source.id, source]));
  for (const source of project.sources) {
    if (!source.video && !source.audio) ctx.addIssue({ code: 'custom', message: 'Source has no video or audio' });
  }
  for (const track of project.tracks) {
    allIds.push(track.id);
    for (const clip of track.clips ?? []) {
      allIds.push(clip.id);
      const source = sources.get(clip.sourceId);
      if ((track.kind !== 'audio' && track.kind !== 'video') || clip.inMs >= clip.outMs ||
        clip.outMs > (source?.durationMs ?? -1) ||
        (track.kind === 'video' ? !source?.video : !source?.audio) || studioClipDuration(clip) === 0) {
        ctx.addIssue({ code: 'custom', message: 'Invalid clip range, source or track' });
      }
    }
    const ordered = [...(track.clips ?? [])].sort((a, b) => a.timelineStartMs - b.timelineStartMs);
    ordered.slice(1).forEach((after, index) => {
      const before = ordered[index];
      const overlap = before.timelineStartMs + studioClipDuration(before) - after.timelineStartMs;
      if (overlap > 0 && !project.transitions.some((transition) =>
        transition.fromClipId === before.id && transition.toClipId === after.id && transition.durationMs === overlap)) {
        ctx.addIssue({ code: 'custom', message: 'Clips overlap without a transition' });
      }
    });
    for (const title of track.titles ?? []) {
      allIds.push(title.id);
      if (track.kind !== 'title') ctx.addIssue({ code: 'custom', message: 'Titles need a title track' });
    }
    for (const cue of track.captions ?? []) {
      allIds.push(cue.id);
      if (track.kind !== 'caption' || cue.startMs >= cue.endMs) {
        ctx.addIssue({ code: 'custom', message: 'Invalid caption range or track' });
      }
    }
  }
  for (const transition of project.transitions) {
    const track = project.tracks.find((track) => track.clips?.some((clip) => clip.id === transition.fromClipId));
    const before = track?.clips?.find((clip) => clip.id === transition.fromClipId);
    const after = track?.clips?.find((clip) => clip.id === transition.toClipId);
    if (!before || !after || before.timelineStartMs > after.timelineStartMs ||
      before.timelineStartMs + studioClipDuration(before) - after.timelineStartMs !== transition.durationMs) {
      ctx.addIssue({ code: 'custom', message: 'Transition does not match clips on one track' });
    }
  }
  if (new Set(allIds).size !== allIds.length) ctx.addIssue({ code: 'custom', message: 'Duplicate EDL ID' });
});

export type StudioEdl = z.infer<typeof studioEdlSchema>;
export type StudioTitle = z.infer<typeof studioTitleSchema>;
export type StudioClip = z.infer<typeof studioClipSchema>;

const TITLE_TRACK = 'titles';

export type StudioTitleEdit =
  | { kind: 'addTitle' | 'setTitle'; title: StudioTitle }
  | { kind: 'removeTitle'; titleId: string };

export function studioClipDuration(clip: StudioClip) {
  return Math.round((clip.outMs - clip.inMs) / (clip.speed ?? 1));
}

export function studioDuration(project: StudioEdl) {
  return project.tracks.reduce((duration, track) =>
    (track.clips ?? []).reduce((end, clip) => Math.max(end, clip.timelineStartMs + studioClipDuration(clip)), duration), 0);
}

export function makeStudioProject(videoId: string, title: string, durationMs: number, size: { width: number; height: number }, now: number): StudioEdl {
  return {
    schemaVersion: 1,
    id: `project-${videoId}`,
    metadata: { title, createdAtMs: now, updatedAtMs: now },
    settings: { width: size.width, height: size.height, fps: 30, sampleRate: 48000, channels: 2 },
    sources: [{
      id: 'source', path: `aun:video:${videoId}`, durationMs,
      video: { codec: 'unknown', width: size.width, height: size.height, fps: 30 },
    }],
    tracks: [{ id: 'video', kind: 'video', clips: [{ id: 'clip', sourceId: 'source', inMs: 0, outMs: durationMs, timelineStartMs: 0 }] }],
    transitions: [],
    markers: [],
  };
}

/** Like Core, every edit either produces a valid project or leaves the original alone. */
export function applyTitleEdit(project: StudioEdl, edit: StudioTitleEdit): StudioEdl {
  const next = structuredClone(project);
  const titleId = edit.kind === 'removeTitle' ? edit.titleId : edit.title.id;
  if (edit.kind === 'addTitle') {
    const track = next.tracks.find(({ id }) => id === TITLE_TRACK) ?? { id: TITLE_TRACK, kind: 'title' as const };
    if (!next.tracks.includes(track)) next.tracks.push(track);
    if (track.locked || track.kind !== 'title') throw new Error('Title track is not editable');
    (track.titles ??= []).push(edit.title);
    track.titles.sort((a, b) => a.startMs - b.startMs);
  } else {
    const track = next.tracks.find(({ titles }) => titles?.some(({ id }) => id === titleId));
    if (!track || track.locked) throw new Error('Title is not editable');
    track.titles = track.titles?.filter((title) => title.id !== titleId);
    if (edit.kind === 'setTitle') {
      (track.titles ??= []).push(edit.title);
      track.titles.sort((a, b) => a.startMs - b.startMs);
    }
  }
  return studioEdlSchema.parse(next);
}

export function visibleStudioTitles(project: StudioEdl): StudioTitle[] {
  const duration = studioDuration(project);
  return project.tracks
    .filter((track) => track.kind === 'title' && !track.muted)
    .flatMap((track) => (track.titles ?? []).flatMap((title) =>
      title.startMs < duration ? [{ ...title, durationMs: Math.min(title.durationMs, duration - title.startMs) }] : []))
    .sort((a, b) => a.startMs - b.startMs);
}
