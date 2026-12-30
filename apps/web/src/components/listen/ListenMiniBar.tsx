'use client';

import React, { useState } from 'react';
import { Headphones, ListMusic, Pause, Play, RotateCcw, RotateCw, X } from 'lucide-react';
import { Moon, Trash2 } from '@/components/ui/lucide-legacy-icons';
import { fillTemplate, localizeDigits, metaSeparator } from '@al-ummah/shared-types';
import Link from '@/components/common/AppLink';
import { useLanguage } from '@/hooks/useLanguage';
import { LISTEN_SPEEDS, SLEEP_PRESETS, useListenAudio, type ListenQueueItem, type SleepTimerSetting } from './listen-context';
import { ChannelNames } from '@/components/collaborations/ChannelCredit';
import { cn } from '@/lib/utils';

const namesOf = (item: ListenQueueItem) => (item.channelNames ?? [item.channelName]).map((name) => ({ name }));

function formatClock(seconds: number, locale: string): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const pad = (v: number) => String(v).padStart(2, '0');
  const raw = hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${mins}:${pad(secs)}`;
  return localizeDigits(locale, raw);
}

function sleepLabel(setting: SleepTimerSetting, locale: string, labels: { off: string; end: string; mins: string }): string {
  if (setting === 'off') return labels.off;
  if (setting === 'end') return labels.end;
  return fillTemplate(locale, labels.mins, { minutes: setting });
}

export function ListenMiniBar() {
  const { t, lang, isRTL } = useLanguage();
  const {
    enabled,
    current,
    isPlaying,
    currentTime,
    duration,
    playbackRate,
    queue,
    sleepTimer,
    sleepRemainingSec,
    error,
    togglePlay,
    seek,
    skipBy,
    setPlaybackRate,
    setSleepTimer,
    removeFromQueue,
    clearQueue,
    playQueuedItem,
    stopListening,
  } = useListenAudio();

  const [showSleep, setShowSleep] = useState(false);
  const [showQueue, setShowQueue] = useState(false);

  if (!enabled || !current) return null;

  const severalNames = namesOf(current).length > 1;
  const listen = t.listen;
  const labels = {
    listenMode: listen?.listenMode ?? 'Listen',
    play: listen?.play ?? 'Play',
    pause: listen?.pause ?? 'Pause',
    back15: listen?.back15 ?? 'Back 15 seconds',
    forward30: listen?.forward30 ?? 'Forward 30 seconds',
    speed: listen?.speed ?? 'Speed',
    sleepTimer: listen?.sleepTimer ?? 'Sleep timer',
    sleepOff: listen?.sleepOff ?? 'Off',
    sleepMinutes: listen?.sleepMinutes ?? '{minutes} min',
    sleepEndOfEpisode: listen?.sleepEndOfEpisode ?? 'End of episode',
    queue: listen?.queue ?? 'Up next',
    queueEmpty: listen?.queueEmpty ?? 'Your listening queue is empty.',
    clearQueue: listen?.clearQueue ?? 'Clear',
    removeFromQueue: listen?.removeFromQueue ?? 'Remove',
    closeMiniPlayer: listen?.closeMiniPlayer ?? 'Close audio player',
    openWatchPage: listen?.openWatchPage ?? 'Open video page',
  };

  const nextSpeed = () => {
    const idx = LISTEN_SPEEDS.indexOf(playbackRate as (typeof LISTEN_SPEEDS)[number]);
    const next = LISTEN_SPEEDS[(idx + 1) % LISTEN_SPEEDS.length] ?? 1;
    setPlaybackRate(next);
  };

  const progressMax = duration > 0 ? duration : Math.max(currentTime, 1);

  return (
    <aside
      dir={isRTL ? 'rtl' : 'ltr'}
      aria-label={labels.listenMode}
      data-keep-clear=""
      data-testid="listen-mini-bar"
      style={{ zIndex: 55 }}
      className="fixed bottom-(--tabbar-space) inset-x-0 lg:start-[var(--rail,72px)] z-50 shadow-lg"
    >
      <div
        style={{
          backgroundColor: 'var(--fanous-c-drawer-bg, var(--fanous-color-surface))',
          borderColor: 'var(--fanous-color-outline)',
        }}
        className="w-full border-t pb-(--bottom-inset)"
      >
      {/* Sleep timer popover */}
      {showSleep && (
        <div
          role="dialog"
          aria-label={labels.sleepTimer}
          data-testid="listen-sleep-popover"
          style={{
            backgroundColor: 'var(--fanous-color-surface)',
            borderColor: 'var(--fanous-color-outline)',
          }}
          className="absolute bottom-full end-4 mb-2 w-56 rounded-lg border shadow-xl p-2"
        >
          <div className="px-2 py-1 text-xs font-semibold text-[var(--fanous-color-text-secondary)]">{labels.sleepTimer}</div>
          <div className="flex flex-col gap-1">
            {SLEEP_PRESETS.map((preset) => {
              const active = sleepTimer === preset;
              return (
                <button
                  key={String(preset)}
                  type="button"
                  data-testid={`listen-sleep-${String(preset)}`}
                  onClick={() => {
                    setSleepTimer(preset);
                    setShowSleep(false);
                  }}
                  className={`text-start px-2.5 py-1.5 rounded text-sm transition-colors ${
                    active
                      ? 'bg-brand text-on-brand font-medium'
                      : 'text-[var(--fanous-color-text-primary)] hover:bg-[var(--fanous-color-surface-raised)]'
                  }`}
                >
                  {sleepLabel(preset, lang, { off: labels.sleepOff, end: labels.sleepEndOfEpisode, mins: labels.sleepMinutes })}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Queue drawer */}
      {showQueue && (
        <div
          role="dialog"
          aria-label={labels.queue}
          data-testid="listen-queue-drawer"
          style={{
            backgroundColor: 'var(--fanous-color-surface)',
            borderColor: 'var(--fanous-color-outline)',
          }}
          className="absolute bottom-full end-4 mb-2 w-80 max-w-[calc(100vw-2rem)] max-h-80 overflow-y-auto rounded-lg border shadow-xl p-3"
        >
          <div className="flex items-center justify-between pb-2 mb-2 border-b border-[var(--fanous-color-divider)]">
            <span className="text-sm font-semibold text-[var(--fanous-color-text-primary)]">
              {labels.queue} ({localizeDigits(lang, queue.length)})
            </span>
            {queue.length > 0 && (
              <button
                type="button"
                data-testid="listen-queue-clear"
                onClick={clearQueue}
                className="text-xs text-[var(--fanous-color-error-text)] hover:underline"
              >
                {labels.clearQueue}
              </button>
            )}
          </div>
          {queue.length === 0 ? (
            <p className="text-xs text-[var(--fanous-color-text-secondary)] py-3 text-center" data-testid="listen-queue-empty">
              {labels.queueEmpty}
            </p>
          ) : (
            <ul className="space-y-1.5">
              {queue.map((item) => (
                <li
                  key={item.videoId}
                  data-testid={`listen-queue-item-${item.videoId}`}
                  className="flex items-center justify-between gap-2 p-1.5 rounded hover:bg-[var(--fanous-color-surface-raised)]"
                >
                  <button
                    type="button"
                    onClick={() => {
                      void playQueuedItem(item.videoId);
                    }}
                    className="min-w-0 flex-1 text-start"
                  >
                    <div dir="auto" className="own-dir text-sm font-medium text-[var(--fanous-color-text-primary)] truncate">{item.title}</div>
                    <ChannelNames channels={namesOf(item)} className="text-xs text-[var(--fanous-color-text-secondary)]" />
                  </button>
                  <button
                    type="button"
                    aria-label={labels.removeFromQueue}
                    data-testid={`listen-queue-remove-${item.videoId}`}
                    onClick={() => removeFromQueue(item.videoId)}
                    className="p-1.5 rounded text-[var(--fanous-color-text-secondary)] hover:text-[var(--fanous-color-error-text)]"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Inline playback error banner when a queued track fails to resolve */}
      {error && (
        <div
          role="alert"
          data-testid="listen-mini-bar-error"
          className="px-3 py-1.5 text-xs bg-[var(--fanous-color-surface-raised)] text-[var(--fanous-color-error-text)] border-b border-[var(--fanous-color-outline)]"
        >
          {error}
        </div>
      )}

      {/* Progress bar */}
      <div className="px-3 pt-1">
        <input
          type="range"
          dir="ltr"
          min={0}
          max={progressMax}
          value={Math.min(currentTime, progressMax)}
          onChange={(e) => seek(Number(e.target.value))}
          aria-label={labels.listenMode}
          data-testid="listen-progress"
          className="w-full h-1.5 accent-brand cursor-pointer"
        />
      </div>

      {/* Main controls row */}
      <div className="max-w-7xl mx-auto px-2.5 sm:px-3 py-2 flex items-center justify-between gap-2 sm:gap-3">
        {/* Track metadata */}
        <Link
          href={`/${lang}/video/${encodeURIComponent(current.videoId)}`}
          aria-label={labels.openWatchPage}
          data-testid="listen-track-link"
          className="flex items-center gap-2 sm:gap-2.5 min-w-0 flex-1"
        >
          {current.thumbnailUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={current.thumbnailUrl}
              alt=""
              className="w-9 h-9 sm:w-10 sm:h-10 rounded object-cover flex-shrink-0 bg-[var(--fanous-color-surface-raised)]"
            />
          ) : (
            <div className="w-9 h-9 sm:w-10 sm:h-10 rounded bg-brand-soft flex items-center justify-center flex-shrink-0">
              <Headphones className="w-5 h-5 text-brand-ink" />
            </div>
          )}
          <div className="min-w-0">
            <div dir="auto" className="own-dir text-xs sm:text-sm font-semibold text-[var(--fanous-color-text-primary)] truncate" data-testid="listen-track-title">
              {current.title}
            </div>
            <div className="flex min-w-0 text-[11px] sm:text-xs text-[var(--fanous-color-text-secondary)]">
              <ChannelNames channels={namesOf(current)} />
              {/* Several names need the phone's whole line; the seek bar still shows where it is */}
              <span className={cn('shrink-0 whitespace-pre', severalNames && 'max-sm:hidden')}>{metaSeparator(lang)}</span>
              <bdi dir="ltr" className={cn('shrink-0', severalNames && 'max-sm:hidden')}>
                <bdi>{formatClock(currentTime, lang)}</bdi>
                {' / '}
                <bdi>{formatClock(duration, lang)}</bdi>
              </bdi>
            </div>
          </div>
        </Link>

        {/* Playback buttons */}
        <div dir="ltr" className="flex items-center gap-0.5 sm:gap-2 flex-shrink-0">
          <button
            type="button"
            aria-label={labels.back15}
            data-testid="listen-back-15"
            onClick={() => skipBy(-15)}
            className="hidden sm:inline-flex p-2 rounded-full text-[var(--fanous-color-text-primary)] hover:bg-[var(--fanous-color-surface-raised)]"
          >
            <RotateCcw className="w-4 h-4" />
          </button>
          <button
            type="button"
            aria-label={isPlaying ? labels.pause : labels.play}
            data-testid="listen-play-toggle"
            onClick={togglePlay}
            className="p-2 sm:p-2.5 rounded-full bg-brand text-on-brand hover:bg-brand-hover hover:text-[var(--fanous-color-on-primary-hover)] transition-colors"
          >
            {isPlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
          </button>
          <button
            type="button"
            aria-label={labels.forward30}
            data-testid="listen-forward-30"
            onClick={() => skipBy(30)}
            className="hidden sm:inline-flex p-2 rounded-full text-[var(--fanous-color-text-primary)] hover:bg-[var(--fanous-color-surface-raised)]"
          >
            <RotateCw className="w-4 h-4" />
          </button>
        </div>

        {/* Speed, sleep timer, queue, close */}
        <div className="flex items-center gap-0.5 sm:gap-1.5 flex-shrink-0">
          <button
            type="button"
            aria-label={labels.speed}
            data-testid="listen-speed-button"
            onClick={nextSpeed}
            className="px-1.5 sm:px-2 py-1 rounded text-xs font-semibold border border-[var(--fanous-color-outline)] text-[var(--fanous-color-text-primary)] hover:bg-[var(--fanous-color-surface-raised)]"
          >
            {localizeDigits(lang, `${playbackRate}×`)}
          </button>
          <button
            type="button"
            aria-label={labels.sleepTimer}
            data-testid="listen-sleep-button"
            onClick={() => {
              setShowSleep((v) => !v);
              setShowQueue(false);
            }}
            className={`p-1.5 sm:px-2 sm:py-1.5 rounded flex items-center gap-1 text-xs ${
              sleepTimer !== 'off'
                ? 'bg-brand-soft text-brand-ink font-medium'
                : 'text-[var(--fanous-color-text-primary)] hover:bg-[var(--fanous-color-surface-raised)]'
            }`}
          >
            <Moon className="w-4 h-4" />
            {sleepRemainingSec !== null && <span data-testid="listen-sleep-remaining">{formatClock(sleepRemainingSec, lang)}</span>}
          </button>
          <button
            type="button"
            aria-label={labels.queue}
            data-testid="listen-queue-button"
            onClick={() => {
              setShowQueue((v) => !v);
              setShowSleep(false);
            }}
            className="p-1.5 sm:px-2 sm:py-1.5 rounded flex items-center gap-1 text-xs text-[var(--fanous-color-text-primary)] hover:bg-[var(--fanous-color-surface-raised)]"
          >
            <ListMusic className="w-4 h-4" />
            {queue.length > 0 && <span>{localizeDigits(lang, queue.length)}</span>}
          </button>
          <button
            type="button"
            aria-label={labels.closeMiniPlayer}
            data-testid="listen-close-button"
            onClick={stopListening}
            className="p-1.5 rounded text-[var(--fanous-color-text-secondary)] hover:bg-[var(--fanous-color-surface-raised)]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>
      </div>
    </aside>
  );
}
