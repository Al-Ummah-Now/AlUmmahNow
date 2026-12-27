'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  applyTitleEdit, formatMediaTimecode, studioClipEnd, studioSourceAt, studioDuration, studioTitleLines, visibleStudioTitles, type StudioClip, type StudioEdl, type StudioTitle,
} from '@al-ummah/shared-types';
import Link from '@/components/common/AppLink';
import { CustomVideoPlayer, type CustomVideoPlayerProps } from '@/components/VideoPlayer';
import { FitFrame } from '@/components/VideoPlayer/FitFrame';
import { StudioTimeline } from './StudioTimeline';
import { StudioTitleOverlay } from '@/components/studio/overlay/StudioTitleOverlay';
import { PageSave } from '@/components/common/PageSave';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { useLanguage } from '@/hooks/useLanguage';
import { useLeaveGuard } from '@/hooks/useLeaveGuard';
import { reportError } from '@/lib/errors/reporter';
import { fetchStudioAsset, getBrandKit, type BrandKit } from '@/lib/studio/brand-client';
import { dismissCaptionReview, exportProject, getExport, getPublication, getTimelineSource, loadProject, publishExport, revertPublication, saveProject,
  type StudioExportState, type StudioProjectState, type StudioPublication, } from '@/lib/studio/project-client';
import type { VideoObject } from '@/interfaces';

type PublicationMode = 'replace' | 'draft' | 'revert';
type Player = Parameters<NonNullable<CustomVideoPlayerProps['onPlayerReady']>>[0] & {
  playbackRate?: (rate: number) => number | void;
  ended?: () => boolean;
};
type Draft = { id?: string; type: StudioTitle['style']['position']; ar: string; en: string; start: string; duration: string };
type History = { past: StudioEdl[]; current: StudioEdl; next: StudioEdl[] };

const newTitle = (time: number, duration: number): Draft => ({
  type: 'lowerThird', ar: '', en: '', start: String(time / 1000), duration: String(Math.min(3000, duration - time) / 1000),
});

const titleDraft = (title: StudioTitle): Draft => ({
  id: title.id, type: title.style.position, ar: title.text.ar ?? '', en: title.text.en ?? '',
  start: String(title.startMs / 1000), duration: String(title.durationMs / 1000),
});

const letterDirection = (language: string) => language === 'ar' ? 'rtl' : 'ltr';

const clipAt = (clips: StudioClip[] | undefined, time: number, duration: number) => clips?.find((clip) => {
  const end = studioClipEnd(clip);
  return time >= clip.timelineStartMs && (time < end || time === duration && end === duration);
});

const previewSourceTime = (clip: StudioClip, time: number) => Math.min(clip.outMs - 1, studioSourceAt(clip, time)) / 1000;

export function StudioTitlesEditor({ channelId, locale, video, canPublish }: { channelId: string; locale: string; video: VideoObject; canPublish: boolean }) {
  const { t, lang } = useLanguage();
  const copy = t.studio.titles;
  const [history, setHistory] = useState<History>();
  const [saved, setSaved] = useState<StudioProjectState>();
  const [brand, setBrand] = useState<BrandKit>();
  const [logo, setLogo] = useState<string>();
  const [draft, setDraft] = useState<Draft>();
  const [formDirty, setFormDirty] = useState(false);
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [sourceUrls, setSourceUrls] = useState<Record<string, string>>({});
  const [job, setJob] = useState<StudioExportState>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ error?: boolean; text: string; ref?: string }>();
  const { confirm, dialog } = useConfirm();
  const [publishing, setPublishing] = useState<{ exportId: string; mode: PublicationMode; state: StudioPublication }>();
  const [previewOriginal, setPreviewOriginal] = useState(false);
  const player = useRef<Player>(null);
  const playerClip = useRef<string | undefined>(undefined);
  const project = history?.current;
  const duration = project ? studioDuration(project) : 0;
  const durationRef = useRef(duration);
  const playhead = Math.min(time, duration);
  const clips = project?.tracks.find(({ kind }) => kind === 'video')?.clips;
  const clip = clipAt(clips, playhead, duration);
  const source = project?.sources.find(({ id }) => id === clip?.sourceId);
  const sourceId = source?.path.slice('aun:video:'.length);
  const dirty = !!project && project !== saved?.project;
  const leave = useLeaveGuard(dirty || formDirty, copy.discard);

  const baseSource = previewOriginal
    ? `/api/studio-preview/${encodeURIComponent(channelId)}/${encodeURIComponent(video.id)}`
    : video.playUrl || video.videoUrl;
  const videoSource = sourceId === video.id ? baseSource : (sourceId && sourceUrls[sourceId]) || '';
  const sources = useMemo(() => videoSource ? [{
    src: videoSource, type: videoSource.includes('.m3u8') ? 'application/x-mpegURL' : 'video/mp4',
  }] : [], [videoSource]);

  const updatePublication = useCallback((exportId: string, mode: PublicationMode, state: StudioPublication) => {
    setPublishing({ exportId, mode, state });
    if (state.status === 'ready' && mode !== 'draft') {
      setPreviewOriginal(true);
      setSaved((current) => current && {
        ...current, activeExportId: mode === 'replace' ? exportId : undefined, captionTimingReview: state.captionTimingReview,
      });
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let logoUrl: string | undefined;
    Promise.all([loadProject(channelId, video.id, controller.signal), getBrandKit(channelId, controller.signal)])
      .then(async ([opened, kit]) => {
        if (controller.signal.aborted) return;
        setSaved(opened);
        setPreviewOriginal(!!opened.activeExportId);
        setHistory({ past: [], current: opened.project, next: [] });
        setBrand(kit.kit);
        if (opened.revision) {
          await getExport(channelId, video.id, opened.revision, controller.signal).then((render) => {
            if (!controller.signal.aborted) setJob(render);
          }).catch(() => undefined);
          const candidates: [PublicationMode, string][] = [['replace', opened.revision], ['draft', opened.revision]];
          if (opened.activeExportId) candidates.unshift(['revert', opened.activeExportId]);
          for (const [mode, id] of candidates) {
            const state = await getPublication(channelId, video.id, id, mode, controller.signal).catch(() => undefined);
            if (state && !controller.signal.aborted) {
              updatePublication(id, mode, state);
              break;
            }
          }
        }
        if (kit.kit.logo) {
          const blob = await fetchStudioAsset(channelId, kit.kit.logo, controller.signal);
          if (!controller.signal.aborted) {
            logoUrl = URL.createObjectURL(blob);
            setLogo(logoUrl);
          }
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          const ref = reportError(error, { shown: true, extra: { channelId, videoId: video.id, action: 'studio-project-load' } });
          setNotice({ error: true, text: copy.failed, ref });
        }
      });
    return () => {
      controller.abort();
      if (logoUrl) URL.revokeObjectURL(logoUrl);
    };
  }, [channelId, video.id, copy.failed, updatePublication]);

  useEffect(() => {
    if (!sourceId || sourceId === video.id || sourceUrls[sourceId]) return;
    const controller = new AbortController();
    void getTimelineSource(channelId, video.id, sourceId, controller.signal).then(({ playUrl }) => {
      if (!controller.signal.aborted) setSourceUrls((current) => ({ ...current, [sourceId]: playUrl }));
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) {
        const ref = reportError(error, { shown: true, extra: { videoId: video.id, action: 'studio-source-preview' } });
        setNotice({ error: true, text: copy.failed, ref });
      }
    });
    return () => controller.abort();
  }, [channelId, video.id, sourceId, sourceUrls, copy.failed]);

  useLayoutEffect(() => {
    durationRef.current = duration;
    setTime((current) => Math.min(current, duration));
  }, [duration]);

  const gap = !clip && playhead < duration;
  useEffect(() => {
    if (!playing || !gap) return;
    let last = performance.now();
    let frame: number;
    const step = (now: number) => {
      const elapsed = Math.max(0, Math.floor(now - last));
      last += elapsed;
      if (elapsed) setTime((playhead) => Math.min(duration, playhead + elapsed));
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [duration, gap, playing]);

  useEffect(() => {
    if (playing && time >= duration) setPlaying(false);
  }, [duration, playing, time]);

  const exportId = job?.exportId;
  const exportStatus = job?.status;
  const publicationMode = publishing?.mode;
  const publicationStatus = publishing?.state.status;
  const publishingExport = publishing?.exportId;

  useEffect(() => {
    if (!exportId || exportStatus !== 'queued') return;
    const controller = new AbortController();
    const timer = window.setInterval(() => {
      void getExport(channelId, video.id, exportId, controller.signal).then((updated) => {
        if (!controller.signal.aborted) setJob(updated);
      }).catch((error: unknown) => {
        if (!controller.signal.aborted) reportError(error, { extra: { videoId: video.id, action: 'studio-export-status' } });
      });
    }, 3000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [exportId, exportStatus, channelId, video.id]);

  useEffect(() => {
    if (!publishingExport || !publicationMode || publicationStatus !== 'processing') return;
    const mode = publicationMode;
    const controller = new AbortController();
    const timer = window.setInterval(() => {
      void getPublication(channelId, video.id, publishingExport, mode, controller.signal).then((state) => {
        if (!controller.signal.aborted) updatePublication(publishingExport, mode, state);
      }).catch((error: unknown) => {
        if (!controller.signal.aborted) reportError(error, { extra: { videoId: video.id, action: 'studio-publish-status' } });
      });
    }, 3000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [publishingExport, publicationStatus, publicationMode, channelId, video.id, updatePublication]);

  async function publish(mode: PublicationMode) {
    const id = mode === 'revert' ? saved?.activeExportId : job?.status === 'ready' ? job.exportId : undefined;
    if (!canPublish || !id || busy || publishing?.state.status === 'processing') return;
    if (mode === 'replace' && !await confirm({ title: copy.replace, description: copy.replaceBody, confirmLabel: copy.replace, danger: false })) return;
    setBusy(true);
    setNotice(undefined);
    try {
      const state = mode === 'revert'
        ? await revertPublication(channelId, video.id, id)
        : await publishExport(channelId, video.id, id, mode);
      updatePublication(id, mode, state);
    } catch (error) {
      const ref = reportError(error, { shown: true, extra: { videoId: video.id, action: 'studio-publish', mode } });
      setNotice({ error: true, text: copy.failed, ref });
    } finally {
      setBusy(false);
    }
  }

  function onPlayerReady(instance: Player, item: StudioClip) {
    player.current = instance;
    playerClip.current = item.id;
    instance.playbackRate?.(item.speed ?? 1);
    instance.volume(Math.min(1, item.volume ?? 1));
    const end = studioClipEnd(item);
    const advance = () => {
      if (player.current !== instance) return;
      const currentDuration = durationRef.current;
      const hasNext = end < currentDuration;
      if (hasNext) {
        player.current = null;
        playerClip.current = undefined;
      }
      setTime(Math.min(end, currentDuration));
      setPlaying(hasNext);
      instance.pause();
    };
    instance.on('play', () => { if (player.current === instance) setPlaying(true); });
    instance.on('pause', () => { if (player.current === instance && !instance.ended?.()) setPlaying(false); });
    instance.on('ended', advance);
    instance.on('timeupdate', () => {
      if (player.current !== instance) return;
      const sourceMs = Math.round((instance.currentTime() ?? 0) * 1000);
      const offset = Math.max(0, Math.round((sourceMs - item.inMs) / (item.speed ?? 1)));
      if (sourceMs >= item.outMs) {
        advance();
        return;
      }
      const paused = instance.paused();
      setTime((current) => paused && current >= durationRef.current ? current : Math.min(end - 1, item.timelineStartMs + offset));
    });
    instance.on('dispose', () => {
      if (player.current === instance) {
        player.current = null;
        playerClip.current = undefined;
      }
    });
    if (playing && playhead < duration) void instance.play()?.catch(() => setPlaying(false));
  }

  async function dismissCaptionNotice() {
    setBusy(true);
    try {
      await dismissCaptionReview(channelId, video.id);
      setSaved((current) => current && { ...current, captionTimingReview: undefined });
    } catch (error) {
      const ref = reportError(error, { shown: true, extra: { videoId: video.id, action: 'studio-caption-review-dismiss' } });
      setNotice({ error: true, text: copy.failed, ref });
    } finally {
      setBusy(false);
    }
  }

  function seek(ms: number) {
    const clamped = Math.max(0, Math.min(ms, duration));
    const target = clipAt(clips, clamped, duration);
    setTime(clamped);
    if (target && playerClip.current === target.id) {
      if (clamped === duration) player.current?.pause();
      player.current?.currentTime(previewSourceTime(target, clamped));
    }
  }

  function changeDraft(fields: Partial<Draft>) {
    setDraft((value) => value && { ...value, ...fields });
    setFormDirty(true);
  }

  function apply(next: StudioEdl) {
    setHistory((value) => value && { past: [...value.past.slice(-49), value.current], current: next, next: [] });
    setFormDirty(false);
    setDraft(undefined);
    setNotice(undefined);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || !project || !brand) return;
    const startMs = Math.round(Number(draft.start) * 1000);
    const durationMs = Math.round(Number(draft.duration) * 1000);
    if (startMs < 0 || startMs >= duration || durationMs <= 0 || !(draft.ar.trim() || draft.en.trim())) {
      setNotice({ error: true, text: copy.invalid });
      return;
    }
    const prior = project.tracks.flatMap((track) => track.titles ?? []).find((title) => title.id === draft.id);
    const background = draft.type !== 'center' && (brand.lowerThird.style === 'box' ? brand.colors.primary :
      brand.lowerThird.style === 'bar' ? brand.colors.secondary : undefined);
    const style = prior?.style.position === draft.type ? prior.style : {
      fontFamily: 'Noto Sans Arabic', sizePt: draft.type === 'center' ? 44 : 28, position: draft.type,
      color: brand.colors.text, ...(background ? { background } : {}),
    };
    const title: StudioTitle = {
      id: draft.id ?? crypto.randomUUID(), startMs, durationMs, text: { ...prior?.text, ar: draft.ar.trim(), en: draft.en.trim() }, style,
    };
    try {
      apply(applyTitleEdit(project, { kind: draft.id ? 'setTitle' : 'addTitle', title }));
      seek(startMs);
    } catch {
      setNotice({ error: true, text: copy.invalid });
    }
  }

  function undo() {
    setHistory((value) => {
      const prior = value?.past.at(-1);
      return value && prior ? { past: value.past.slice(0, -1), current: prior, next: [value.current, ...value.next] } : value;
    });
  }

  function redo() {
    setHistory((value) => {
      const next = value?.next[0];
      return value && next ? { past: [...value.past, value.current], current: next, next: value.next.slice(1) } : value;
    });
  }

  async function action(render: boolean) {
    if (!project || !saved || busy || formDirty) return;
    setBusy(true);
    setNotice(undefined);
    try {
      const ready = draft || dirty || !saved.revision
        ? await saveProject(channelId, video.id, { revision: saved.revision, project })
        : saved;
      setSaved(ready);
      setHistory((value) => value && { ...value, current: ready.project });
      if (render && ready.revision) {
        const exported = await exportProject(channelId, video.id, ready.revision);
        if (exportId !== exported.exportId) setPublishing(undefined);
        setJob(exported);
      }
      else setNotice({ text: copy.saved });
    } catch (error) {
      const ref = reportError(error, { shown: true, extra: { videoId: video.id, action: render ? 'studio-export' : 'studio-project-save' } });
      setNotice({ error: true, text: error instanceof Error && error.message === 'project_changed' ? copy.conflict : copy.failed, ref });
    } finally {
      setBusy(false);
    }
  }

  const list = project?.tracks.flatMap((track) => track.titles ?? []) ?? [];
  const placed = project ? visibleStudioTitles(project).filter((title) => playhead >= title.startMs && playhead < title.startMs + title.durationMs) : [];
  const base = `/${locale}/studio/${encodeURIComponent(channelId)}/content/videos`;
  const downloadHref = job && `/studio-download/export/${encodeURIComponent(channelId)}/${encodeURIComponent(video.id)}/${encodeURIComponent(job.exportId)}`;
  return (
    <div className="mx-auto max-w-6xl space-y-5" data-testid="studio-titles">
      {leave}{dialog}
      <header className="space-y-1">
        <Link href={`${base}/${encodeURIComponent(video.id)}/edit`} className="text-sm text-muted-foreground hover:underline">{copy.back}</Link>
        <h1 className="text-xl font-semibold">{t.studio.timeline.heading}</h1>
        <p className="own-dir text-sm text-muted-foreground" dir="auto">{video.title}</p>
      </header>
      {saved?.captionTimingReview && (
        <div className="flex flex-wrap items-center gap-2">
          <p role="status" className="text-sm text-muted-foreground">{t.studio.timeline.reviewCaptions}</p>
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => void dismissCaptionNotice()}>{t.studio.timeline.dismissCaptionReview}</Button>
        </div>
      )}
      {notice && <p role={notice.error ? 'alert' : 'status'} className={notice.error ? 'text-[var(--fanous-color-error-text)]' : 'text-muted-foreground'}>{notice.text}{notice.ref && <> <bdi>{notice.ref}</bdi></>}</p>}
      {!project || !brand ? (!notice?.error && <p role="status">{t.common.loading}</p>) : (
        <>
          <div className="grid gap-5 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
            <section aria-label={copy.preview} className="min-w-0 rounded-xl border border-border bg-card p-4 text-card-foreground">
              <h2 className="mb-3 font-semibold">{copy.preview}</h2>
              <div dir="ltr" className="relative overflow-hidden rounded-lg bg-muted" data-testid="studio-titles-frame">
                {clip && source && sources.length > 0 ? (
                  <CustomVideoPlayer
                    key={`${clip.id}-${clip.inMs}-${clip.outMs}-${clip.timelineStartMs}-${videoSource}`}
                    videoId={sourceId ?? video.id} sources={sources} poster={sourceId === video.id ? video.thumbnailUrl : undefined}
                    enableAnalytics={false} enableWebSocket={false} enableWatchProgress={false}
                    initialPortrait={project.settings.height > project.settings.width}
                    startTime={previewSourceTime(clip, playhead)}
                    lang={lang} onPlayerReady={(instance) => onPlayerReady(instance, clip)}
                  />
                ) : (
                  <FitFrame ratio={project.settings.width / project.settings.height} className="flex items-center justify-center bg-background">
                    {gap && <Button variant="outline" onClick={() => setPlaying((active) => !active)}>
                      {playing ? t.studio.timeline.pauseGap : t.studio.timeline.playGap}
                    </Button>}
                  </FitFrame>
                )}
                {placed.map((title) => (
                  <StudioTitleOverlay key={title.id} text={title.text} position={title.style.position} side={brand.lowerThird.position}
                    template={brand.lowerThird.style} color={title.style.color} background={title.style.background} accent={brand.colors.primary} logo={logo} />
                ))}
              </div>
              <input type="range" min={0} max={duration} step={1} value={playhead} dir="ltr"
                aria-label={copy.usePlayhead} aria-valuetext={formatMediaTimecode(lang, playhead)} onChange={(event) => seek(Number(event.target.value))} className="mt-3 w-full accent-[var(--aun-btn-filled-bg)]" />
            </section>
            <section aria-label={copy.titles} className="min-w-0 space-y-3 rounded-xl border border-border bg-card p-4 text-card-foreground">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="font-semibold">{copy.titles}</h2>
                <Button variant="outline" size="sm" disabled={busy || formDirty} onClick={() => setDraft(newTitle(Math.min(time, Math.max(0, duration - 1)), duration))}>{copy.add}</Button>
              </div>
              {list.length ? <ul className="space-y-1">
                {list.map((title) => (
                  <li key={title.id}>
                    <Button variant={draft?.id === title.id ? 'secondary' : 'ghost'} className="w-full justify-between" disabled={busy || formDirty} onClick={() => { setDraft(titleDraft(title)); seek(title.startMs); }}>
                      <bdi className="truncate">{title.text[lang] || studioTitleLines(title.text)[0]?.[1]}</bdi>
                      <bdi dir="ltr">{formatMediaTimecode(lang, title.startMs)}</bdi>
                    </Button>
                  </li>
                ))}
              </ul> : <p className="text-sm text-muted-foreground">{copy.empty}</p>}
              {draft && (
                <form onSubmit={submit} className="space-y-3 border-t border-border pt-3">
                  <label className="grid gap-1 text-sm">{copy.type}
                    <select value={draft.type} onChange={(event) => changeDraft({ type: event.target.value as Draft['type'] })} className="h-10 w-full rounded-md border border-input bg-background px-2">
                      <option value="center">{copy.title}</option>
                      <option value="lowerThird">{copy.lowerThird}</option>
                      {draft.type === 'top' && <option value="top">{copy.title}</option>}
                    </select>
                  </label>
                  {(['ar', 'en'] as const).map((language) => (
                    <label key={language} className="grid gap-1 text-sm">{language === 'ar' ? copy.arabic : copy.english}
                      <Input dir={letterDirection(language)} lang={language} maxLength={500} value={draft[language]} onChange={(event) => changeDraft({ [language]: event.target.value })} />
                    </label>
                  ))}
                  <div className="grid grid-cols-2 gap-2">
                    <label className="grid gap-1 text-sm">{copy.start}
                      <Input type="number" min={0} max={duration / 1000} step={0.001} required dir="ltr" value={draft.start} onChange={(event) => changeDraft({ start: event.target.value })} />
                    </label>
                    <label className="grid gap-1 text-sm">{copy.duration}
                      <Input type="number" min={0.001} max={duration / 1000} step={0.001} required dir="ltr" value={draft.duration} onChange={(event) => changeDraft({ duration: event.target.value })} />
                    </label>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button type="submit" size="sm">{copy.apply}</Button>
                    <Button type="button" size="sm" variant="ghost" onClick={() => { setDraft(undefined); setFormDirty(false); }}>{t.common.cancel}</Button>
                    {draft.id && <Button type="button" size="sm" variant="ghost" onClick={() => { if (draft.id) apply(applyTitleEdit(project, { kind: 'removeTitle', titleId: draft.id })); }}>{copy.remove}</Button>}
                  </div>
                </form>
              )}
            </section>
          </div>
          <StudioTimeline channelId={channelId} videoId={video.id} videoTitle={video.title} project={project}
            playhead={playhead} locked={busy || formDirty} apply={apply} seek={seek} />
          {job && (
            <section aria-label={copy.export} className="space-y-3 rounded-xl border border-border bg-card p-4 text-card-foreground">
              <p role={job.status === 'failed' ? 'alert' : 'status'}>
                {job.status === 'queued' ? copy.exporting : job.status === 'failed' ? copy.exportFailed : copy.exportReady}
              </p>
              {job.status === 'ready' && downloadHref && (
                <div className="flex flex-wrap gap-2">
                  <Button asChild variant="outline"><a href={downloadHref}>{copy.download}</a></Button>
                  {canPublish && <>
                    <Button variant="secondary" disabled={busy || publishing?.state.status === 'processing'} onClick={() => void publish('replace')}>{copy.replace}</Button>
                    <Button variant="secondary" disabled={busy || publishing?.state.status === 'processing'} onClick={() => void publish('draft')}>{copy.saveDraft}</Button>
                  </>}
                </div>
              )}
            </section>
          )}
          {publishing && <p role={publishing.state.status === 'failed' ? 'alert' : 'status'}>
            {publishing.state.status === 'processing' ? copy.processing : publishing.state.status === 'failed' ? copy.failed : copy.published}
            {publishing.mode === 'draft' && publishing.state.status === 'ready' && (
              <> <Link href={`${base}/${encodeURIComponent(publishing.state.videoId)}/edit`} className="text-sm underline">{copy.draftLink}</Link></>
            )}
          </p>}
          <PageSave className="gap-2">
            <Button variant="outline" onClick={undo} disabled={!history?.past.length || busy || formDirty}>{copy.undo}</Button>
            <Button variant="outline" onClick={redo} disabled={!history?.next.length || busy || formDirty}>{copy.redo}</Button>
            <Button onClick={() => void action(true)} disabled={busy || job?.status === 'queued' || publishing?.state.status === 'processing' || formDirty}>{copy.export}</Button>
            {canPublish && saved?.activeExportId && (
              <Button variant="outline" disabled={busy || publishing?.state.status === 'processing'} onClick={() => void publish('revert')}>{copy.restore}</Button>
            )}
            <Button variant="secondary" onClick={() => void action(false)} disabled={!dirty || busy || formDirty} data-testid="studio-titles-save">{copy.save}</Button>
          </PageSave>
        </>
      )}
    </div>
  );
}
