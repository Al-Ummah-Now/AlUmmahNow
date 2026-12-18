import { studioClipDuration, studioEdlSchema, type StudioClip, type StudioEdl } from './studio-edl.ts';

type Track = StudioEdl['tracks'][number];
type NewClip = Omit<StudioClip, 'timelineStartMs'> & { timelineStartMs?: number };

export type StudioTimelineEdit =
  | { op: 'split'; clipId: string; atMs: number; newId: string }
  | { op: 'trim'; clipId: string; inMs: number; outMs: number }
  | { op: 'rippleDeleteClip'; clipId: string }
  | { op: 'rippleDeleteRange'; startMs: number; endMs: number }
  | { op: 'join'; leftId: string; rightId: string }
  | { op: 'move'; clipId: string; trackId: string; startMs: number }
  | { op: 'append'; trackId: string; clip: NewClip };

export const studioClipEnd = (clip: StudioClip) => clip.timelineStartMs + studioClipDuration(clip);
export const studioSourceAt = (clip: StudioClip, ms: number) =>
  Math.min(clip.outMs, clip.inMs + Math.round(Math.max(0, ms - clip.timelineStartMs) * (clip.speed ?? 1)));

export function pruneStudioTimelineSources(project: StudioEdl): StudioEdl {
  const referenced = new Set(project.tracks.flatMap(({ clips }) => (clips ?? []).map(({ sourceId }) => sourceId)));
  const sources = project.sources.filter(({ id }, index) => index === 0 || referenced.has(id));
  return sources.length === project.sources.length ? project : { ...project, sources };
}

function validateTimelineEdit(project: StudioEdl) {
  const videoTracks = project.tracks.filter(({ kind }) => kind === 'video');
  if (videoTracks.length && !videoTracks.some(({ clips }) => clips?.length)) throw new Error('Keep at least one video clip');
  return studioEdlSchema.parse(pruneStudioTimelineSources(project));
}

function unlocked(track: Track | undefined): Track {
  if (!track || track.locked) throw new Error('Track is not editable');
  return track;
}

function insert(track: Track, clip: StudioClip) {
  (track.clips ??= []).push(clip);
  track.clips.sort((a, b) => a.timelineStartMs - b.timelineStartMs);
}

function dropTransitions(project: StudioEdl, touched: Set<string>) {
  project.transitions = project.transitions.filter(({ fromClipId, toClipId }) => !touched.has(fromClipId) && !touched.has(toClipId));
}

function rippleRange(project: StudioEdl, start: number, end: number) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) throw new Error('Invalid cut range');
  const shift = end - start;
  const map = (ms: number) => ms <= start ? ms : ms >= end ? ms - shift : start;
  const touched = new Set<string>();
  const ids = new Set([
    ...project.sources, ...project.markers, ...project.transitions, ...project.tracks,
    ...project.tracks.flatMap((track) => [...track.clips ?? [], ...track.titles ?? [], ...track.captions ?? []]),
  ].map(({ id }) => id));
  function splitId(id: string) {
    for (let count = 1; ; count++) {
      const suffix = count === 1 ? '_r' : `_r${count}`;
      const candidate = id.slice(0, 128 - suffix.length) + suffix;
      if (ids.has(candidate)) continue;
      ids.add(candidate);
      return candidate;
    }
  }
  for (const track of project.tracks.filter((track) => !track.locked)) {
    track.clips = track.clips?.flatMap((clip) => {
      if (studioClipEnd(clip) <= start) return [clip];
      if (clip.timelineStartMs >= end) return [{ ...clip, timelineStartMs: clip.timelineStartMs - shift }];
      touched.add(clip.id);
      const pair: StudioClip[] = [];
      const before = clip.timelineStartMs < start;
      if (before) pair.push({ ...clip, outMs: studioSourceAt(clip, start) });
      if (studioClipEnd(clip) > end) pair.push({
        ...clip, id: before ? splitId(clip.id) : clip.id, inMs: studioSourceAt(clip, end), timelineStartMs: start,
      });
      return pair;
    });
    track.titles = track.titles?.flatMap((title) => {
      const startMs = map(title.startMs);
      const durationMs = map(title.startMs + title.durationMs) - startMs;
      return durationMs > 0 ? [{ ...title, startMs, durationMs }] : [];
    });
    track.captions = track.captions?.flatMap((cue) => {
      const startMs = map(cue.startMs);
      const endMs = map(cue.endMs);
      return endMs > startMs ? [{ ...cue, startMs, endMs }] : [];
    });
  }
  project.markers = project.markers.flatMap((marker) => marker.timeMs >= start && marker.timeMs < end ? [] : [{ ...marker, timeMs: map(marker.timeMs) }]);
  dropTransitions(project, touched);
}

/** The Core millisecond clip operations. Validate the entire copy before replacing the live project. */
export function applyStudioTimelineEdit(project: StudioEdl, edit: StudioTimelineEdit): StudioEdl {
  const next = structuredClone(project);
  if (edit.op === 'rippleDeleteRange') {
    rippleRange(next, edit.startMs, edit.endMs);
    return validateTimelineEdit(next);
  }
  if (edit.op === 'append') {
    const track = unlocked(next.tracks.find(({ id }) => id === edit.trackId));
    const end = Math.max(0, ...(track.clips ?? []).map(studioClipEnd));
    insert(track, { ...edit.clip, timelineStartMs: edit.clip.timelineStartMs ?? end });
    return validateTimelineEdit(next);
  }
  const tracked = edit.op === 'join' ? edit.leftId : edit.clipId;
  const track = unlocked(next.tracks.find(({ clips }) => clips?.some(({ id }) => id === tracked)));
  const clips = track.clips!;
  const index = clips.findIndex(({ id }) => id === tracked);
  const clip = clips[index];
  switch (edit.op) {
    case 'split': {
      if (edit.atMs <= clip.timelineStartMs || edit.atMs >= studioClipEnd(clip)) throw new Error('Split point is outside the clip');
      const sourceCut = studioSourceAt(clip, edit.atMs);
      clips.splice(index, 1, { ...clip, outMs: sourceCut }, { ...clip, id: edit.newId, inMs: sourceCut, timelineStartMs: edit.atMs });
      for (const transition of next.transitions) if (transition.fromClipId === clip.id) transition.fromClipId = edit.newId;
      break;
    }
    case 'trim': {
      const start = clip.timelineStartMs + (edit.inMs - clip.inMs) / (clip.speed ?? 1);
      if (start < 0) throw new Error('Trim would start before the timeline');
      clips[index] = { ...clip, inMs: edit.inMs, outMs: edit.outMs, timelineStartMs: Math.round(start) };
      dropTransitions(next, new Set([clip.id]));
      break;
    }
    case 'join': {
      const right = clips.find(({ id }) => id === edit.rightId);
      if (!right || clip.sourceId !== right.sourceId || clip.outMs !== right.inMs || studioClipEnd(clip) !== right.timelineStartMs ||
          (clip.speed ?? 1) !== (right.speed ?? 1) || (clip.volume ?? 1) !== (right.volume ?? 1)) throw new Error('Clips do not continue one another');
      clip.outMs = right.outMs;
      track.clips = clips.filter(({ id }) => id !== right.id);
      next.transitions = next.transitions.filter(({ toClipId }) => toClipId !== right.id);
      for (const transition of next.transitions) if (transition.fromClipId === right.id) transition.fromClipId = clip.id;
      break;
    }
    case 'move': {
      const target = unlocked(next.tracks.find(({ id }) => id === edit.trackId));
      clips.splice(index, 1);
      insert(target, { ...clip, timelineStartMs: edit.startMs });
      dropTransitions(next, new Set([clip.id]));
      break;
    }
    case 'rippleDeleteClip': {
      clips.splice(index, 1);
      const later = clips.filter(({ timelineStartMs }) => timelineStartMs > clip.timelineStartMs);
      const shift = Math.min(studioClipDuration(clip), ...later.map(({ timelineStartMs }) => timelineStartMs - clip.timelineStartMs));
      for (const item of later) item.timelineStartMs -= shift;
      dropTransitions(next, new Set([clip.id]));
      break;
    }
  }
  return validateTimelineEdit(next);
}
