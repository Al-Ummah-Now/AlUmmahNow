"use client";
import React, { useState } from "react";
import type { Player } from "video.js";
import { removeUnwantedChars } from "@/lib/utility";
import { PlayerOptions, startsPortrait } from "../interface";
import { VideoPlayerWithChapters } from "@/components/VideoPagePlayer/VideoPlayerWithChapters";
import { useAuth } from "@/components/AuthProvider/authContext";
import { getLocalizedValue } from "@al-ummah/shared-types";
import { useLanguage } from "@/hooks/useLanguage";
import { VideoDetails } from "@/components/VideoPagePlayer/VideoDetails";
import { playerChannelHref, playerChannelName } from "@/lib/video/player-channel";
import { creditChannels, creditNames } from '@/lib/collaborations/credit';
import { useDeliveryPlayback } from "../useDeliveryPlayback";
import { ListenModeSwitch } from "../ListenModeSwitch";
import { useWatchPlayer } from "../useWatchPlayer";

interface WatchPlayerProps {
  options: PlayerOptions;
  /** Start position in seconds (?t= on the watch page) */
  startTime?: number;
  /** Gives the watch page the Video.js player (share "start at current time") */
  onPlayerReady?: (player: Player) => void;
  /** Start playing once loaded (playlist playback or an in-app advance; muted fallback when the browser refuses) */
  autoplayIntent?: boolean;
  /** Started by the countdown rather than the viewer: counted as an autoplayed view */
  autoplayedView?: boolean;
  /** Inside a playlist: start at 0 and offer the saved position instead of jumping to it */
  offerResume?: boolean;
  /** Directly under the player, above the title */
  below?: React.ReactNode;
}

const VideoPlayerRTL: React.FC<WatchPlayerProps> = ({ options, startTime, onPlayerReady, autoplayIntent, autoplayedView, offerResume, below }) => {
  const { user } = useAuth();
  const { t } = useLanguage();

  const title = getLocalizedValue(options.titleLocalized, options.title, 'ar');
  const channelName = playerChannelName(options, 'ar');
  const { playerRef, handleWatchPlayerReady } = useWatchPlayer(onPlayerReady);
  const [isListenView, setIsListenView] = useState(false);

  // Bunny or R2 per the admin switch, one-time fallback to Bunny, QoE: same hook as the LTR player
  const { videoSources, posterUrl, handlePlayerReady, handlePlaybackError } = useDeliveryPlayback(options, handleWatchPlayerReady);

  return (
    <>
      <div className="flex flex-col w-full mt-0 relative" dir="rtl">
        <div className={`w-full rounded-lg overflow-visible 2xl:max-w-[1920px] 2xl:max-h-[1080px] ${isListenView ? "hidden" : ""}`}>
          {/* New Custom Video.js Player with Arabic/RTL support */}
          <VideoPlayerWithChapters
            videoId={options.id}
            expectChapters={options.hasChapters === true}
            userId={user?.id}
            sources={videoSources}
            poster={posterUrl}
            initialPortrait={startsPortrait(options)}
            controls={true}
            autoplay={false}
            enableAnalytics={true}
            enableWebSocket={false}
            isLive={false}
            isShort={options.isShort === true}
            lang="ar"
            audioTracks={options.audioTracks}
            className="w-full"
            ariaLabel={t.a11y.videoPlayerFor.replace('{title}', removeUnwantedChars(title))}
            title={removeUnwantedChars(title)}
            startTime={startTime}
            onPlayerReady={handlePlayerReady}
            onPlaybackError={handlePlaybackError}
            autoplayIntent={autoplayIntent}
            autoplayedView={autoplayedView}
            offerResume={offerResume}
          />
        </div>
        <ListenModeSwitch
          videoId={options.id}
          title={removeUnwantedChars(title)}
          channelName={removeUnwantedChars(creditNames(options, 'ar'))}
          channelNames={options.collaborators?.length ? creditChannels(options, 'ar').map((channel) => channel.name) : undefined}
          thumbnailUrl={posterUrl}
          duration={options.duration}
          getVideoPlaybackState={() => {
            const p = playerRef.current as (Player & { playbackRate?: (r?: number) => number }) | null;
            return {
              currentTime: Number(p?.currentTime?.() ?? startTime ?? 0),
              playbackRate: Number(p?.playbackRate?.() ?? 1),
            };
          }}
          pauseVideo={() => {
            try {
              const p = playerRef.current;
              if (p && !p.isDisposed?.()) p.pause?.();
            } catch {
              // Ignore video.js tech-not-ready pause errors.
            }
          }}
          resumeVideoAt={(seconds, rate) => {
            const p = playerRef.current as (Player & { playbackRate?: (r?: number) => number }) | null;
            if (!p) return;
            p.playbackRate?.(rate);
            p.currentTime?.(seconds);
            void p.play?.();
          }}
          isListenView={isListenView}
          onListenViewChange={setIsListenView}
        />
      </div>
      {below}
      <VideoDetails title={title} channelName={channelName} channelHref={playerChannelHref('ar', options)} options={options} avatarAlt={t.a11y.channelAvatar.replace('{channel}', removeUnwantedChars(channelName))} />
    </>
  );
};

export default VideoPlayerRTL;