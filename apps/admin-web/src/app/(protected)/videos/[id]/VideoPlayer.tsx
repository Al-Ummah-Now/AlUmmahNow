'use client';

/**
 * Admin preview player. The signed HLS playlists api-videos names (`sources`,
 * in its order; `playUrl` alone from an older one) play natively where the
 * browser can (Safari); elsewhere hls.js is loaded once from cdnjs, pinned and
 * checked with SRI. One that fails gives way to the next, a plain MP4
 * (videoUrl) last.
 */
import { useEffect, useRef, useState } from 'react';
import { useLanguage } from '@/i18n/I18nProvider';

const HLS_SRC = 'https://cdnjs.cloudflare.com/ajax/libs/hls.js/1.5.20/hls.min.js';
const HLS_SRI = 'sha384-V5ruNBgmYcC3SJRUQeNykAAAgde5gOFq/Hu0CZj7bygDP0yRIhkvX8+w0u/7mRvr';

interface HlsInstance {
  loadSource(src: string): void;
  attachMedia(el: HTMLMediaElement): void;
  destroy(): void;
  on(event: string, cb: (event: string, data: { fatal?: boolean }) => void): void;
}
interface HlsCtor {
  new (): HlsInstance;
  isSupported(): boolean;
  Events: { ERROR: string };
}

let hlsLoading: Promise<HlsCtor | null> | null = null;
function loadHls(): Promise<HlsCtor | null> {
  const existing = (window as unknown as { Hls?: HlsCtor }).Hls;
  if (existing) return Promise.resolve(existing);
  hlsLoading ??= new Promise((resolve) => {
    const script = document.createElement('script');
    script.src = HLS_SRC;
    script.integrity = HLS_SRI;
    script.crossOrigin = 'anonymous';
    script.referrerPolicy = 'no-referrer';
    script.onload = () => resolve((window as unknown as { Hls?: HlsCtor }).Hls ?? null);
    script.onerror = () => {
      hlsLoading = null;
      resolve(null);
    };
    document.head.appendChild(script);
  });
  return hlsLoading;
}

interface Props {
  playUrl: string | null;
  videoUrl: string | null;
  sources?: ReadonlyArray<{ src: string }>;
  poster: string | null;
  title: string;
}

export function VideoPlayer({ playUrl, videoUrl, sources, poster, title }: Props) {
  const { t } = useLanguage();
  const ref = useRef<HTMLVideoElement>(null);
  const [failed, setFailed] = useState(false);
  // One string, so a new array with the same addresses does not start the video again
  const playlists = (sources?.length ? sources.map((s) => s.src) : playUrl ? [playUrl] : []).join('\n');

  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    const urls = playlists ? playlists.split('\n') : [];
    let hls: HlsInstance | null = null;
    let cancelled = false;
    let at = -1;
    setFailed(false);
    const next = () => {
      if (cancelled) return;
      hls?.destroy();
      hls = null;
      at += 1;
      const url = urls[at];
      if (!url) {
        if (at === urls.length && videoUrl) video.src = videoUrl;
        else setFailed(true);
      } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src = url;
      } else {
        void loadHls().then((Hls) => {
          if (cancelled) return;
          if (!Hls?.isSupported()) return next();
          const player = new Hls();
          hls = player;
          player.on(Hls.Events.ERROR, (_e, data) => {
            if (data?.fatal && hls === player) next();
          });
          player.loadSource(url);
          player.attachMedia(video);
        });
      }
    };
    // hls.js reports its own errors; this is for an address the element itself plays
    const onError = () => {
      if (!hls && video.getAttribute('src')) next();
    };
    video.addEventListener('error', onError);
    if (urls.length || videoUrl) next();
    return () => {
      cancelled = true;
      video.removeEventListener('error', onError);
      hls?.destroy();
    };
  }, [playlists, videoUrl]);

  if (!playlists && !videoUrl) {
    return (
      <div className="aspect-video w-full rounded bg-surface-2 flex items-center justify-center text-fg-muted text-sm" data-testid="video-no-preview">
        {t('videos.noPreview')}
      </div>
    );
  }
  // The message covers the frame. Under it, it would push the page down when the stream fails, a moment after the
  // page opened: a click on Edit below landed beside the button and was lost. The outer box takes the space a help
  // card keeps free beside its first element, so the message covers the video and not that space.
  return (
    <div>
      <div className="relative" data-testid="video-preview">
        <video ref={ref} controls={!failed} playsInline preload="metadata" poster={poster ?? undefined} aria-label={title} className="aspect-video w-full rounded bg-fg" data-testid="video-player" />
        {failed && (
          <p role="status" className="absolute inset-0 flex items-center justify-center rounded bg-surface-2 text-sm text-fg-muted" data-testid="video-preview-failed">
            {t('videos.noPreview')}
          </p>
        )}
      </div>
    </div>
  );
}
