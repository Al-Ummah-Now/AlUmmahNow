'use client';

/**
 * Admin preview player. The signed HLS playlists api-videos names (`sources`, in its order; `playUrl` alone from an
 * older one) play through hls.js, loaded once from cdnjs, pinned and checked with SRI; natively only where hls.js cannot
 * run or did not load. hls.js comes first, also in Chrome and Safari which play HLS themselves, because only it tells
 * that a slow segment is still arriving. A copy that fails, or sends nothing for a while (lib/player-watch.ts), gives way to the next at the
 * same place, a plain MP4 (videoUrl) last. With none left it says why, and "Try again" reads the page again for fresh
 * addresses: they are signed for a limited time.
 */
import { useCallback, useEffect, useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { useLanguage } from '@/i18n/I18nProvider';
import { secondaryButtonClass } from '@/components/ui';
import { failureOf, GIVE_UP_MS, mainFailure, NATIVE_GIVE_UP_MS, WATCH_EVERY_MS, watchFor, type PlayFailure } from '@/lib/player-watch';

const HLS_SRC = 'https://cdnjs.cloudflare.com/ajax/libs/hls.js/1.5.20/hls.min.js';
const HLS_SRI = 'sha384-V5ruNBgmYcC3SJRUQeNykAAAgde5gOFq/Hu0CZj7bygDP0yRIhkvX8+w0u/7mRvr';

interface HlsEvent {
  fatal?: boolean;
  response?: { code?: number };
  /** The segment on its way; `loaded` grows as its bytes arrive */
  frag?: { stats?: { loaded?: number } };
}
interface HlsInstance {
  loadSource(src: string): void;
  attachMedia(el: HTMLMediaElement): void;
  destroy(): void;
  on(event: string, cb: (event: string, data: HlsEvent) => void): void;
}
interface HlsCtor {
  new (config?: { startPosition?: number }): HlsInstance;
  isSupported(): boolean;
  Events: { ERROR: string; FRAG_LOADING?: string; LEVEL_LOADED?: string };
}

let hlsLoading: Promise<HlsCtor | null> | null = null;
function loadHls(): Promise<HlsCtor | null> {
  const existing = (window as unknown as { Hls?: HlsCtor }).Hls;
  if (existing) return Promise.resolve(existing);
  hlsLoading ??= new Promise((resolve) => {
    const script = document.createElement('script');
    const end = (Hls: HlsCtor | null) => {
      window.clearTimeout(timer);
      if (!Hls) hlsLoading = null;
      resolve(Hls);
    };
    const timer = window.setTimeout(() => end(null), GIVE_UP_MS);
    script.src = HLS_SRC;
    script.integrity = HLS_SRI;
    script.crossOrigin = 'anonymous';
    script.referrerPolicy = 'no-referrer';
    script.onload = () => end((window as unknown as { Hls?: HlsCtor }).Hls ?? null);
    script.onerror = () => end(null);
    document.head.appendChild(script);
  });
  return hlsLoading;
}

/** What the server of an address the element plays itself answers: the element does not say. */
async function statusOf(url: string): Promise<number | null> {
  try {
    return (await fetch(url, { method: 'GET', headers: { range: 'bytes=0-0' }, cache: 'no-store', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(4000) })).status;
  } catch {
    return null;
  }
}

interface Props {
  playUrl: string | null;
  videoUrl: string | null;
  sources?: ReadonlyArray<{ src: string }>;
  poster: string | null;
  title: string;
  /** Still being prepared: then there is nothing to play yet */
  processing?: boolean;
  /** False: whoever shows the player has controls of its own under it, as the browser's cover the lower part of the picture */
  controls?: boolean;
  /** "Try again" gets fresh addresses with this, where reading the page again gives none */
  onAgain?: () => Promise<void>;
  /** Whether the message that nothing plays covers the picture */
  onFailed?: (failed: boolean) => void;
  /** Gets the element when it appears, and null when it goes; the same function each time */
  onVideo?: (video: HTMLVideoElement | null) => void;
}

export function VideoPlayer({ playUrl, videoUrl, sources, poster, title, processing, controls = true, onAgain, onFailed, onVideo }: Props) {
  const { t } = useLanguage();
  const router = useRouter();
  const ref = useRef<HTMLVideoElement | null>(null);
  const hold = useCallback((video: HTMLVideoElement | null) => {
    ref.current = video;
    onVideo?.(video);
  }, [onVideo]);
  const [failed, setFailed] = useState<PlayFailure | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [refreshing, startRefresh] = useTransition();
  /** Where the person was, for the next copy and for "Try again" */
  const place = useRef({ at: 0, playing: false });
  // One string, so a new array with the same addresses does not start the video again
  const playlists = (sources?.length ? sources.map((s) => s.src) : playUrl ? [playUrl] : []).join('\n');

  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    const urls = playlists ? playlists.split('\n') : [];
    const failures: PlayFailure[] = [];
    let hls: HlsInstance | null = null;
    let loading: HlsEvent['frag'];
    let steps = 0;
    let cancelled = false;
    let done = false;
    let at = -1;
    let over = watchFor();
    setFailed(null);

    const remember = () => {
      if (video.currentTime > 0) place.current.at = video.currentTime;
      // Paused before anything loaded is the browser's doing, when a copy is swapped; after that it is the person's
      if (!video.paused) place.current.playing = true;
      else if (video.readyState > 0) place.current.playing = false;
    };
    const resume = () => {
      const { at: seconds, playing } = place.current;
      if (seconds > 0 && Math.abs(video.currentTime - seconds) > 0.5) video.currentTime = seconds;
      if (playing) void video.play().catch(() => undefined);
    };
    const giveUp = (status: number | null, timedOut: boolean) => {
      const own = !hls && status === null ? video.getAttribute('src') : null;
      const mine = failures.push(failureOf(status, timedOut, navigator.onLine !== false)) - 1;
      // The browser played it itself: ask its server why, while the next copy starts
      if (own) void statusOf(own).then((code) => {
        if (cancelled || code === null) return;
        failures[mine] = failureOf(code, timedOut, navigator.onLine !== false);
        if (done) setFailed(mainFailure(failures));
      });
      next();
    };
    const next = () => {
      if (cancelled || done) return;
      remember();
      hls?.destroy();
      hls = null;
      loading = undefined;
      over = watchFor();
      at += 1;
      const url = urls[at];
      if (!url) {
        if (at === urls.length && videoUrl) video.src = videoUrl;
        else {
          done = true;
          video.pause();
          setFailed(mainFailure(failures));
        }
      } else {
        const mine = at;
        const native = !!video.canPlayType('application/vnd.apple.mpegurl');
        const alone = () => {
          over = watchFor(NATIVE_GIVE_UP_MS);
          video.src = url;
        };
        if (native && !('MediaSource' in window) && !('ManagedMediaSource' in window)) return alone();
        void loadHls().then((Hls) => {
          if (cancelled || mine !== at) return;
          if (!Hls?.isSupported()) return native ? alone() : giveUp(null, false);
          const player = new Hls(place.current.at > 0 ? { startPosition: place.current.at } : {});
          hls = player;
          player.on(Hls.Events.ERROR, (_e, data) => {
            if (data?.fatal && hls === player) giveUp(data.response?.code || null, false);
          });
          if (Hls.Events.FRAG_LOADING) player.on(Hls.Events.FRAG_LOADING, (_e, data) => { loading = data.frag; });
          if (Hls.Events.LEVEL_LOADED) player.on(Hls.Events.LEVEL_LOADED, () => { steps += 1; });
          player.loadSource(url);
          player.attachMedia(video);
        });
      }
    };
    // hls.js reports its own errors; this is for an address the element itself plays
    const onError = () => {
      if (!hls && !done && video.getAttribute('src')) giveUp(null, false);
    };
    const onProgress = () => { steps += 1; };
    const timer = window.setInterval(() => {
      if (done || at < 0) return;
      const { buffered, readyState, networkState } = video;
      // Before the start: a browser may put off loading until Play, and is then not waiting. After it: only while playing
      const wanting = readyState < 1 ? !!hls || !video.paused || networkState === 2 : !video.paused && !video.ended && readyState < 3;
      const mark = [steps, loading?.stats?.loaded ?? 0, buffered.length ? buffered.end(buffered.length - 1) : 0, video.currentTime].join();
      if (over(Date.now(), { wanting, mark })) giveUp(null, true);
    }, WATCH_EVERY_MS);
    video.addEventListener('error', onError);
    video.addEventListener('progress', onProgress);
    video.addEventListener('loadedmetadata', resume);
    if (urls.length || videoUrl) next();
    return () => {
      remember();
      cancelled = true;
      window.clearInterval(timer);
      video.removeEventListener('error', onError);
      video.removeEventListener('progress', onProgress);
      video.removeEventListener('loadedmetadata', resume);
      hls?.destroy();
    };
  }, [playlists, videoUrl, attempt]);

  useEffect(() => onFailed?.(!!failed), [failed, onFailed]);

  if (!playlists && !videoUrl) {
    return (
      <div className="flex aspect-video w-full items-center justify-center rounded bg-bg p-4 text-center text-sm text-fg-muted" data-testid="video-no-preview">
        {t(processing ? 'videos.preview.processing' : 'videos.noPreview')}
      </div>
    );
  }
  const again = () => {
    if (onAgain) return startRefresh(async () => {
      await onAgain();
      startRefresh(() => setAttempt((n) => n + 1));
    });
    return startRefresh(() => {
      router.refresh();
      setAttempt((n) => n + 1);
    });
  };
  // The message covers the frame. Under it, it would push the page down when the stream fails, a moment after the
  // page opened: a click on Edit below landed beside the button and was lost. The outer box takes the space a help
  // card keeps free beside its first element, so the message covers the video and not that space.
  return (
    <div>
      <div className="relative" data-testid="video-preview">
        {/* The bars beside a tall video are black in both themes: the theme's own colours turn light in one of them.
            --film is the black behind a video, as on the Shorts page (apps/web/src/theme/short-stage.css) */}
        <video ref={hold} controls={controls && !failed} playsInline preload="metadata" poster={poster ?? undefined} aria-label={title} className="aspect-video w-full rounded bg-[var(--film)] [--film:black]" data-testid="video-player" />
        {failed && (
          <div role="status" className="absolute inset-0 flex flex-col items-center justify-center gap-3 overflow-auto rounded bg-bg p-4 text-center text-sm text-fg" data-testid="video-preview-failed" data-why={failed}>
            <p className="max-w-prose">{t(`videos.preview.${failed}`)}</p>
            <button type="button" onClick={again} disabled={refreshing} className={secondaryButtonClass} data-testid="video-try-again">{t(refreshing ? 'videos.preview.trying' : 'videos.preview.again')}</button>
          </div>
        )}
      </div>
    </div>
  );
}
