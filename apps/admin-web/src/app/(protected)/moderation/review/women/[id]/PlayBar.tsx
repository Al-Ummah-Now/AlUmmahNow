'use client';

/** Play, pause and the time, under the picture: the browser's own controls lie on its lower part, where a box may have to be drawn. */
import { useEffect, useState } from 'react';
import { secondaryButtonClass } from '@/components/ui';
import { useLanguage } from '@/i18n/I18nProvider';

const seekTo = (video: HTMLVideoElement, seconds: number) => { video.currentTime = seconds; };

export function PlayBar({ video, now, clock }: { video: HTMLVideoElement | null; now: number; clock: (ms: number) => string }) {
  const { t } = useLanguage();
  const [playing, setPlaying] = useState(false);
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const el = video;
    if (!el) return undefined;
    const read = () => {
      setPlaying(!el.paused);
      setSeconds(Number.isFinite(el.duration) ? el.duration : 0);
    };
    read();
    const events = ['play', 'pause', 'ended', 'loadedmetadata', 'durationchange'];
    for (const event of events) el.addEventListener(event, read);
    return () => { for (const event of events) el.removeEventListener(event, read); };
  }, [video]);
  const toggle = () => {
    if (video?.paused) void video.play().catch(() => undefined);
    else video?.pause();
  };
  return (
    // A video's time goes from left to right in both languages, as in the browser's own controls
    <div dir="ltr" className="flex items-center gap-3" data-testid="women-play-bar">
      <button type="button" className={`${secondaryButtonClass} shrink-0`} disabled={!video} onClick={toggle} data-testid="women-play">{t(playing ? 'blurWomen.marks.pause' : 'blurWomen.marks.play')}</button>
      <input
        type="range"
        min={0}
        max={Math.max(1, Math.floor(seconds))}
        step={1}
        value={Math.floor(now / 1000)}
        disabled={!video || !seconds}
        aria-label={t('blurWomen.marks.seek')}
        aria-valuetext={clock(now)}
        onChange={(e) => { if (video) seekTo(video, Number(e.target.value)); }}
        className="h-11 min-w-0 flex-1 accent-accent"
        data-testid="women-seek"
      />
      <span className="shrink-0 text-sm tabular-nums text-fg" data-testid="women-time">{clock(now)}</span>
    </div>
  );
}
