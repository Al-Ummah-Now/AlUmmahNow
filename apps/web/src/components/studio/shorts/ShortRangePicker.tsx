'use client';

/**
 * The part of the source a Short is cut from (wiki AUN-SHORTS-EXTRACT §6.3): a bar with start and
 * end handles and the playhead, fields in seconds, nudges, "set at playhead" and a looping clip
 * preview. Its own control, not StudioTimeline: the extractor never edits the video's EDL.
 *
 * The bar always runs left to right (time is LTR in both languages, like the player's progress
 * bar); the labels around it follow the page's direction.
 */
import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { fillTemplate, formatClock, formatNumber, SHORT_EXTRACT_MAX_SECONDS, SHORT_EXTRACT_MIN_SECONDS } from '@al-ummah/shared-types';
import { Button } from '@/components/ui/button';
import { useLanguage } from '@/hooks/useLanguage';
import { clampRange, type ShortRange } from '@/lib/studio/shorts';

interface Props {
  durationSec: number;
  range: ShortRange;
  onChange: (range: ShortRange) => void;
  playheadSec: number;
  onSeek?: (sec: number) => void;
  previewing: boolean;
  onTogglePreview: () => void;
}

const NUDGES = [-1, -0.5, 0.5, 1] as const;
type Handle = 'start' | 'end';

export function ShortRangePicker({ durationSec, range, onChange, playheadSec, onSeek, previewing, onTogglePreview }: Props) {
  const { t, lang } = useLanguage();
  const text = t.studio.shorts.range;
  const barRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState<Handle | null>(null);
  const duration = durationSec > 0 ? durationSec : Math.max(range.endSec, SHORT_EXTRACT_MAX_SECONDS);
  const pct = (sec: number) => `${Math.min(100, Math.max(0, (sec / duration) * 100))}%`;
  const length = range.endSec - range.startSec;

  const set = (handle: Handle, sec: number) => {
    const next = handle === 'start' ? { startSec: sec, endSec: range.endSec } : { startSec: range.startSec, endSec: sec };
    onChange(clampRange(next, durationSec, handle));
  };
  const nudge = (handle: Handle, by: number) => set(handle, (handle === 'start' ? range.startSec : range.endSec) + by);

  const secAt = (clientX: number) => {
    const box = barRef.current?.getBoundingClientRect();
    if (!box || box.width <= 0) return 0;
    return Math.min(duration, Math.max(0, ((clientX - box.left) / box.width) * duration));
  };
  const onPointerDown = (handle: Handle) => (event: PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    (event.currentTarget as Element).setPointerCapture?.(event.pointerId);
    setDragging(handle);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (dragging) set(dragging, secAt(event.clientX));
  };
  const onPointerUp = () => setDragging(null);
  const onKey = (handle: Handle) => (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 0.1 : 0.5;
    // The bar is left to right in both languages: ← is always earlier
    if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') nudge(handle, -step);
    else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') nudge(handle, step);
    else if (event.key === 'Home') set(handle, 0);
    else if (event.key === 'End') set(handle, duration);
    else return;
    event.preventDefault();
  };

  const signed = (n: number) => formatNumber(lang, n, { signDisplay: 'always', maximumFractionDigits: 1 });
  const handleClass = 'absolute top-1/2 h-11 w-4 -translate-x-1/2 -translate-y-1/2 cursor-ew-resize touch-none rounded-sm border-2 border-primary bg-background shadow focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';
  const tooShort = length < Math.min(SHORT_EXTRACT_MIN_SECONDS, durationSec || SHORT_EXTRACT_MIN_SECONDS) - 0.05;

  const field = (handle: Handle) => {
    const value = handle === 'start' ? range.startSec : range.endSec;
    return (
      <div className="flex flex-col gap-1">
        <label htmlFor={`short-${handle}`} className="text-sm font-medium text-foreground">
          {handle === 'start' ? text.startSeconds : text.endSeconds}
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <input
            id={`short-${handle}`}
            data-testid={`short-${handle}-input`}
            type="number"
            dir="ltr"
            inputMode="decimal"
            step={0.1}
            min={0}
            max={duration}
            // A new value from outside (drag, nudge) replaces what was typed
            key={value}
            defaultValue={value}
            onBlur={(event) => {
              const next = Number(event.currentTarget.value);
              if (Number.isFinite(next) && next !== value) set(handle, next);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur();
            }}
            className="h-11 w-28 rounded-md border border-input bg-background px-3 text-sm text-foreground"
          />
          <span className="text-sm tabular-nums text-muted-foreground" data-testid={`short-${handle}-clock`}>{formatClock(lang, value)}</span>
          <div className="flex flex-wrap gap-1">
            {NUDGES.map((by) => (
              <Button
                key={by}
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 min-w-11"
                data-testid={`short-${handle}-nudge-${by}`}
                aria-label={fillTemplate(lang, handle === 'start' ? text.nudgeStart : text.nudgeEnd, { direction: by < 0 ? text.nudgeBack : text.nudgeForward, seconds: Math.abs(by) })}
                onClick={() => nudge(handle, by)}
              >
                <span dir="ltr">{signed(by)}</span>
              </Button>
            ))}
          </div>
        </div>
      </div>
    );
  };

  return (
    <section aria-labelledby="short-range-heading" className="flex flex-col gap-4" data-testid="short-range-picker">
      <h2 id="short-range-heading" className="text-base font-semibold text-foreground">{text.heading}</h2>
      <div
        ref={barRef}
        dir="ltr"
        role="group"
        aria-label={text.bar}
        data-testid="short-range-bar"
        className="relative h-14 select-none rounded-md bg-muted"
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onPointerDown={(event) => {
          if (event.target === barRef.current) onSeek?.(secAt(event.clientX));
        }}
      >
        <div
          className="pointer-events-none absolute inset-y-2 rounded-sm bg-primary/30 ring-1 ring-primary"
          data-testid="short-range-selection"
          style={{ left: pct(range.startSec), width: `calc(${pct(range.endSec)} - ${pct(range.startSec)})` }}
        />
        <div
          aria-hidden="true"
          data-testid="short-range-playhead"
          className="pointer-events-none absolute inset-y-0 w-0.5 bg-foreground"
          style={{ left: pct(playheadSec) }}
        />
        {(['start', 'end'] as const).map((handle) => {
          const value = handle === 'start' ? range.startSec : range.endSec;
          return (
            <div
              key={handle}
              role="slider"
              tabIndex={0}
              data-testid={`short-${handle}-handle`}
              aria-label={handle === 'start' ? text.start : text.end}
              aria-valuemin={0}
              aria-valuemax={Math.round(duration * 10) / 10}
              aria-valuenow={value}
              aria-valuetext={formatClock(lang, value)}
              className={handleClass}
              style={{ left: pct(value) }}
              onPointerDown={onPointerDown(handle)}
              onKeyDown={onKey(handle)}
            />
          );
        })}
      </div>
      <p className="flex flex-wrap gap-x-4 text-sm text-muted-foreground">
        <span data-testid="short-range-length" className={tooShort ? 'text-destructive' : 'text-foreground'}>
          {text.length.replace('{length}', formatClock(lang, length))}
        </span>
        <span>{text.limits}</span>
        <span data-testid="short-range-playhead-time">{text.playhead.replace('{time}', formatClock(lang, playheadSec))}</span>
      </p>
      <div className="grid gap-4 sm:grid-cols-2">
        {field('start')}
        {field('end')}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" className="min-h-11" data-testid="short-set-start" onClick={() => set('start', playheadSec)}>{text.setStart}</Button>
        <Button type="button" variant="outline" className="min-h-11" data-testid="short-set-end" onClick={() => set('end', playheadSec)}>{text.setEnd}</Button>
        <Button type="button" variant={previewing ? 'secondary' : 'outline'} className="min-h-11" aria-pressed={previewing} data-testid="short-preview-clip" onClick={onTogglePreview}>
          {previewing ? text.stopPreview : text.previewClip}
        </Button>
      </div>
    </section>
  );
}
