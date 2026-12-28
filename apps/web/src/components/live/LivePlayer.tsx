'use client';

/**
 * Plays a live HLS stream or its recording with the app's video.js setup
 * (lib/video/videojs-setup.ts: VHS, the live badge, the Fanous skin). Both live
 * providers deliver HLS, so the same player serves Bunny and self-hosted.
 *
 * The frame has the stream's shape and fits the screen (FitFrame): the shape its playlist
 * names (lib/video/stream-shape.ts), then the one the video really has.
 *
 * The <video> element is made here, not by React: video.js wraps and later
 * removes it, which React must not see.
 */
import { useEffect, useRef, useState } from 'react';
import type { Player } from 'video.js';
import { SettingsMenu } from '@/components/VideoPlayer/SettingsMenu';
import { FitFrame } from '@/components/VideoPlayer/FitFrame';
import { knownShape, rememberShape } from '@/lib/video/stream-shape';
import { createVideoPlayer, disposeVideoPlayer } from '@/lib/video/videojs-setup';
import { logger } from '@/lib/logger-client';
import '@/theme/player-themes.css';
import '@/styles/video-player.css';
import '@/styles/player-skin.css';

export interface LivePlayerProps {
  src: string;
  lang: 'en' | 'ar';
  label: string;
  poster?: string | null;
  autoplay?: boolean;
  muted?: boolean;
  /** Called once the player is ready, and with null when it is disposed. */
  onPlayer?: (player: Player | null, attachedAt: number) => void;
  testId?: string;
}

export function LivePlayer({ src, lang, label, poster, autoplay = false, muted = false, onPlayer, testId = 'live-player' }: LivePlayerProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const playerRef = useRef<Player | null>(null);
  const [, setSeen] = useState(0);
  // The gear's menu mounts once there is a player
  const [ready, setReady] = useState<Player | null>(null);
  const ratio = knownShape(src) ?? 16 / 9;
  const onPlayerRef = useRef(onPlayer);
  onPlayerRef.current = onPlayer;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const video = document.createElement('video');
    video.className = 'video-js vjs-big-play-centered';
    video.setAttribute('playsinline', '');
    video.setAttribute('aria-label', label);
    if (muted) video.muted = true;
    // Also when the encoder turns the picture during the stream
    const look = () => {
      if (!video.videoWidth || !video.videoHeight) return;
      const shape = video.videoWidth / video.videoHeight;
      rememberShape(src, shape);
      setSeen(shape);
    };
    video.addEventListener('loadedmetadata', look);
    video.addEventListener('resize', look);
    host.appendChild(video);
    const attachedAt = Date.now();
    let player: Player | null = null;
    try {
      player = createVideoPlayer(video, {
        controls: true,
        fluid: false,
        fill: true,
        autoplay: autoplay ? (muted ? 'muted' : 'any') : false,
        muted,
        poster: poster ?? undefined,
        language: lang,
        sources: [{ src, type: 'application/x-mpegURL' }],
      });
      playerRef.current = player;
      player.ready(() => {
        setReady(player);
        onPlayerRef.current?.(player, attachedAt);
      });
    } catch (error) {
      logger.error('[LivePlayer] Could not start the player', { error: error instanceof Error ? error.message : String(error) });
    }
    return () => {
      setReady(null);
      onPlayerRef.current?.(null, attachedAt);
      disposeVideoPlayer(player);
      playerRef.current = null;
      host.replaceChildren();
    };
    // The player is rebuilt only when the stream URL or language changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src, lang]);

  return (
    <>
      <FitFrame ref={hostRef} ratio={ratio} className="overflow-hidden rounded-lg" data-testid={testId} data-src={src} />
      {ready && <SettingsMenu player={ready} lang={lang} />}
    </>
  );
}
