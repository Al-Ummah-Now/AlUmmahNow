'use client';

import { useEffect, useRef, useState } from 'react';
import {
  applyStudioTimelineEdit, formatMediaTimecode, studioClipDuration, studioClipEnd, studioDuration,
  type StudioClip, type StudioEdl, type StudioTimelineEdit,
} from '@al-ummah/shared-types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useLanguage } from '@/hooks/useLanguage';
import { fetchContentPage } from '@/lib/studio/content-client';
import { getTimelineSource } from '@/lib/studio/project-client';
import { studioVideoTitle } from '@/lib/studio/videos';
import { reportError } from '@/lib/errors/reporter';

interface Props {
  channelId: string;
  videoId: string;
  videoTitle: string;
  project: StudioEdl;
  playhead: number;
  locked: boolean;
  apply: (project: StudioEdl) => void;
  seek: (time: number) => void;
}

const ms = (input: string) => input.trim() ? Math.round(Number(input) * 1000) : NaN;

export function StudioTimeline({ channelId, videoId, videoTitle, project, playhead, locked, apply, seek }: Props) {
  const { t, lang } = useLanguage();
  const copy = t.studio.timeline;
  const track = project.tracks.find(({ kind }) => kind === 'video');
  const clips = [...track?.clips ?? []].sort((a, b) => a.timelineStartMs - b.timelineStartMs);
  const duration = studioDuration(project);
  const [selected, setSelected] = useState<string>();
  const [sourceId, setSourceId] = useState(videoId);
  const [query, setQuery] = useState('');
  const [choices, setChoices] = useState<{ id: string; title: string }[]>([]);
  const [problem, setProblem] = useState<{ text: string; ref?: string }>();
  const [lookup, setLookup] = useState(false);
  const appendRequest = useRef<AbortController | null>(null);
  const [cutStart, setCutStart] = useState('');
  const [cutEnd, setCutEnd] = useState('');
  const selectedClip = clips.find(({ id }) => id === selected);
  const shown = selectedClip ?? clips[0];
  const coversAllClips = clips.length > 0 && clips.every((clip) =>
    ms(cutStart) <= clip.timelineStartMs && ms(cutEnd) >= studioClipEnd(clip));
  const next = shown && clips.find((clip) => clip.timelineStartMs === studioClipEnd(shown) && clip.inMs === shown.outMs &&
    clip.sourceId === shown.sourceId && (clip.speed ?? 1) === (shown.speed ?? 1) && (clip.volume ?? 1) === (shown.volume ?? 1));

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void fetchContentPage(channelId, { q: query, limit: 30 }, controller.signal).then(({ items }) => {
        if (!controller.signal.aborted) {
          setChoices(items.filter((item) => item.id !== videoId && ['drafts', 'published', 'scheduled'].includes(item.studioStatus))
            .map((video) => ({ id: video.id, title: studioVideoTitle(video, lang) })));
        }
      }).catch((error: unknown) => {
        if (!controller.signal.aborted) reportError(error, { extra: { channelId, action: 'studio-source-list' } });
      });
    }, 250);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [channelId, videoId, lang, query]);

  useEffect(() => () => { appendRequest.current?.abort(); }, [channelId, videoId, project, locked]);

  function edit(op: StudioTimelineEdit, basedOn = project) {
    if (locked || !track) return false;
    setProblem(undefined);
    try {
      apply(applyStudioTimelineEdit(basedOn, op));
      return true;
    } catch {
      setProblem({ text: copy.invalid });
      return false;
    }
  }

  async function append() {
    if (!track || appendRequest.current || locked) return;
    const controller = new AbortController();
    appendRequest.current = controller;
    setLookup(true);
    setProblem(undefined);
    try {
      const source = sourceId === videoId ? project.sources[0] : (await getTimelineSource(channelId, videoId, sourceId, controller.signal)).source;
      if (controller.signal.aborted) return;
      const sources = project.sources.some(({ id }) => id === source.id)
        ? project.sources.map((item) => item.id === source.id ? source : item)
        : [...project.sources, source];
      const id = crypto.randomUUID();
      if (edit({ op: 'append', trackId: track.id, clip: { id, sourceId: source.id, inMs: 0, outMs: source.durationMs } }, { ...project, sources })) {
        setSelected(id);
        seek(duration);
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      const ref = reportError(error, { shown: true, extra: { channelId, action: 'studio-source-append' } });
      setProblem({ text: copy.sourceFailed, ref });
    } finally {
      appendRequest.current = null;
      setLookup(false);
    }
  }

  function split(clip: StudioClip) {
    const id = crypto.randomUUID();
    const atMs = Math.round(playhead);
    if (edit({ op: 'split', clipId: clip.id, atMs, newId: id })) {
      setSelected(id);
      seek(atMs);
    }
  }

  const sourceTitle = (clip: StudioClip) => {
    const path = project.sources.find(({ id }) => id === clip.sourceId)?.path;
    if (path === `aun:video:${videoId}`) return videoTitle;
    return choices.find((item) => `aun:video:${item.id}` === path)?.title ?? copy.clip;
  };

  return (
    <section aria-label={copy.clips} className="space-y-4 rounded-xl border border-border bg-card p-4 text-card-foreground" data-testid="studio-clip-timeline">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">{copy.clips}</h2>
        <bdi dir="ltr" className="text-xs text-muted-foreground">{formatMediaTimecode(lang, Math.min(playhead, duration))} / {formatMediaTimecode(lang, duration)}</bdi>
      </div>
      <div className="overflow-x-auto">
        <div
          dir="ltr" data-testid="studio-time-axis"
          className="relative h-12 min-w-[26rem] rounded-md border border-border bg-muted"
          onDragOver={(event) => { if (!locked) event.preventDefault(); }}
          onDrop={(event) => {
            event.preventDefault();
            if (!track || locked) return;
            const id = event.dataTransfer.getData('text/plain');
            const clip = clips.find((candidate) => candidate.id === id);
            if (!clip) return;
            const rect = event.currentTarget.getBoundingClientRect();
            const startMs = Math.max(0, Math.round((event.clientX - rect.left) * duration / rect.width));
            if (edit({ op: 'move', clipId: id, trackId: track.id, startMs })) seek(startMs);
          }}
        >
          {clips.map((clip) => (
            <button
              key={clip.id} type="button" draggable={!locked}
              aria-pressed={shown?.id === clip.id}
              onDragStart={(event) => event.dataTransfer.setData('text/plain', clip.id)}
              onClick={() => { setSelected(clip.id); seek(clip.timelineStartMs); }}
              className="absolute inset-y-1 overflow-hidden rounded border border-border bg-background px-2 text-xs font-medium text-foreground aria-pressed:border-[var(--aun-btn-filled-bg)]"
              style={{ left: `${clip.timelineStartMs / duration * 100}%`, width: `${studioClipDuration(clip) / duration * 100}%` }}
            ><bdi className="block truncate">{sourceTitle(clip)}</bdi></button>
          ))}
          {duration > 0 && <div aria-hidden="true" className="pointer-events-none absolute inset-y-0 w-0.5 bg-[var(--aun-btn-filled-bg)]" style={{ left: `${Math.min(playhead, duration) / duration * 100}%` }} />}
        </div>
      </div>
      {problem && <p role="alert" className="text-sm text-[var(--fanous-color-error-text)]">{problem.text}{problem.ref && <> <bdi>{problem.ref}</bdi></>}</p>}
      <fieldset disabled={locked || lookup} className="min-w-0 space-y-4">
        {shown && track && (
          <>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" disabled={playhead <= shown.timelineStartMs || playhead >= studioClipEnd(shown)} onClick={() => split(shown)}>{copy.split}</Button>
              <Button variant="outline" size="sm" disabled={!next} onClick={() => next && edit({ op: 'join', leftId: shown.id, rightId: next.id })}>{copy.join}</Button>
              <Button variant="ghost" size="sm" disabled={clips.length <= 1} onClick={() => edit({ op: 'rippleDeleteClip', clipId: shown.id })}>{copy.remove}</Button>
            </div>
            <form
              key={`${shown.id}-${shown.inMs}-${shown.outMs}-${shown.timelineStartMs}`}
              className="flex flex-wrap items-end gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                const data = new FormData(event.currentTarget);
                if ((event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'move') {
                  const startMs = ms(String(data.get('position') ?? ''));
                  if (edit({ op: 'move', clipId: shown.id, trackId: track.id, startMs })) seek(startMs);
                } else {
                  edit({ op: 'trim', clipId: shown.id, inMs: ms(String(data.get('in') ?? '')), outMs: ms(String(data.get('out') ?? '')) });
                }
              }}
            >
              <label className="grid w-32 gap-1 text-sm">{copy.in}<Input name="in" dir="ltr" type="number" step={0.001} min={0} defaultValue={shown.inMs / 1000} /></label>
              <label className="grid w-32 gap-1 text-sm">{copy.out}<Input name="out" dir="ltr" type="number" step={0.001} min={0} defaultValue={shown.outMs / 1000} /></label>
              <Button type="submit" variant="outline" size="sm">{copy.trim}</Button>
              <label className="grid w-32 gap-1 text-sm">{copy.position}<Input name="position" dir="ltr" type="number" step={0.001} min={0} defaultValue={shown.timelineStartMs / 1000} /></label>
              <Button type="submit" value="move" variant="outline" size="sm">{copy.move}</Button>
            </form>
          </>
        )}
        <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
          event.preventDefault();
          const startMs = ms(cutStart);
          if (edit({ op: 'rippleDeleteRange', startMs, endMs: ms(cutEnd) })) seek(startMs);
        }}>
          <label className="grid w-32 gap-1 text-sm">{copy.cutStart}<Input dir="ltr" type="number" step={0.001} min={0} max={duration / 1000} required value={cutStart} onChange={(event) => setCutStart(event.target.value)} /></label>
          <label className="grid w-32 gap-1 text-sm">{copy.cutEnd}<Input dir="ltr" type="number" step={0.001} min={0} max={duration / 1000} required value={cutEnd} onChange={(event) => setCutEnd(event.target.value)} /></label>
          <Button type="submit" variant="outline" size="sm" disabled={!duration || coversAllClips}>{copy.cut}</Button>
        </form>
        <div className="flex flex-wrap items-end gap-2 border-t border-border pt-3">
          <label className="grid min-w-48 gap-1 text-sm">{copy.search}<Input type="search" dir="auto" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
          <label className="grid max-w-72 min-w-48 gap-1 text-sm">{copy.source}
            <select value={sourceId} onChange={(event) => setSourceId(event.target.value)} className="h-10 min-w-0 truncate rounded-md border border-input bg-background px-2">
              <option value={videoId} dir="auto">{videoTitle}</option>
              {choices.map((video) => <option key={video.id} value={video.id} dir="auto">{video.title}</option>)}
            </select>
          </label>
          <Button type="button" variant="outline" size="sm" onClick={() => void append()}>{copy.append}</Button>
        </div>
      </fieldset>
    </section>
  );
}
