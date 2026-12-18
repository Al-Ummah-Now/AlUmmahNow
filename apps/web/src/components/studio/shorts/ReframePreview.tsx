'use client';

/**
 * How the Short will be framed (wiki AUN-SHORTS-EXTRACT §6.4): crop (a 9:16 or 1:1 window panned
 * by `cropX`), blur fit (the whole frame over a blurred copy of itself) or, for portrait and
 * square sources only, the original framing. The preview is CSS over the playing source, not the
 * render; the output line gives the real size, never upscaled (the media job's rule).
 */
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from 'react';
import { formatInteger, formatNumber, SHORT_ASPECTS, type ShortAspect, type ShortFraming, type ShortFramingMode } from '@al-ummah/shared-types';
import { Button } from '@/components/ui/button';
import { useLanguage } from '@/hooks/useLanguage';
import { canKeepOriginal, clamp01, shortFrameFor, shortOutputSize } from '@/lib/studio/shorts';

interface Props {
  src?: string;
  poster?: string;
  /** The source's display size; unknown is treated as landscape */
  width?: number;
  height?: number;
  framing: ShortFraming;
  onFramingChange: (framing: ShortFraming) => void;
  /** The playing source: the parent reads its playhead and loops the clip */
  videoRef?: RefObject<HTMLVideoElement | null>;
}

/** Where our Shorts player draws its own controls, as a share of the frame (top, bottom, end side). */
export const SHORTS_SAFE_AREA = Object.freeze({ top: 0.08, bottom: 0.18, end: 0.14 });

export function ReframePreview({ src, poster, width, height, framing, onFramingChange, videoRef }: Props) {
  const { t, lang } = useLanguage();
  const text = t.studio.shorts.frame;
  const [safeZones, setSafeZones] = useState(true);
  const backdropRef = useRef<HTMLVideoElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const [panning, setPanning] = useState(false);
  const allowOriginal = canKeepOriginal(width, height);
  const modes: ShortFramingMode[] = allowOriginal ? ['crop', 'blur_fit', 'original'] : ['crop', 'blur_fit'];
  const aspect: ShortAspect = framing.mode === 'original' ? '9:16' : framing.aspect;
  const cropX = framing.mode === 'crop' ? clamp01(framing.cropX) : 0.5;
  const frame = shortFrameFor(framing);
  const output = shortOutputSize(framing, { width, height });
  const frameAspect = framing.mode === 'original' && width && height ? `${width} / ${height}` : `${frame.width} / ${frame.height}`;

  // blur fit's backdrop follows the main video (muted, same time and state)
  useEffect(() => {
    const main = videoRef?.current;
    const back = backdropRef.current;
    if (!main || !back || framing.mode !== 'blur_fit') return;
    const sync = () => {
      if (Math.abs(back.currentTime - main.currentTime) > 0.3) back.currentTime = main.currentTime;
      if (main.paused && !back.paused) back.pause();
      if (!main.paused && back.paused) void back.play?.()?.catch?.(() => undefined);
    };
    const events = ['play', 'pause', 'seeked', 'timeupdate'] as const;
    events.forEach((e) => main.addEventListener(e, sync));
    sync();
    return () => events.forEach((e) => main.removeEventListener(e, sync));
  }, [videoRef, framing.mode, src]);

  const choose = (mode: ShortFramingMode) => {
    if (mode === 'original') onFramingChange({ mode: 'original' });
    else if (mode === 'crop') onFramingChange({ mode: 'crop', aspect, cropX });
    else onFramingChange({ mode: 'blur_fit', aspect });
  };
  const chooseAspect = (next: ShortAspect) => {
    if (framing.mode === 'crop') onFramingChange({ ...framing, aspect: next });
    else if (framing.mode === 'blur_fit') onFramingChange({ ...framing, aspect: next });
  };
  const setCropX = (value: number) => {
    if (framing.mode === 'crop') onFramingChange({ ...framing, cropX: Math.round(clamp01(value) * 1000) / 1000 });
  };

  // The crop window's share of the source's width (full height, the target's aspect)
  const frameRatio = frame.width / frame.height;
  const windowShare = width && height ? Math.min(1, (height * frameRatio) / width) : frameRatio / (16 / 9);
  const cropAt = (clientX: number) => {
    const box = trackRef.current?.getBoundingClientRect();
    if (!box || box.width <= 0 || windowShare >= 1) return cropX;
    const centre = (clientX - box.left) / box.width;
    return (centre - windowShare / 2) / (1 - windowShare);
  };
  const onTrackDown = (event: PointerEvent<HTMLDivElement>) => {
    (event.currentTarget as Element).setPointerCapture?.(event.pointerId);
    setPanning(true);
    setCropX(cropAt(event.clientX));
  };
  const onTrackKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 0.1 : 0.01;
    // cropX is measured from the left in both languages; the track is left to right
    if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') setCropX(cropX - step);
    else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') setCropX(cropX + step);
    else if (event.key === 'Home') setCropX(0);
    else if (event.key === 'End') setCropX(1);
    else return;
    event.preventDefault();
  };

  const modeLabel = (mode: ShortFramingMode) => (mode === 'crop' ? text.crop : mode === 'blur_fit' ? text.blurFit : text.original);
  const percent = formatInteger(lang, Math.round(cropX * 100));
  const fullSize = (n: number) => formatNumber(lang, n, { useGrouping: false });

  return (
    <section aria-labelledby="short-frame-heading" className="flex flex-col gap-4" data-testid="reframe-preview" data-mode={framing.mode} data-aspect={framing.mode === 'original' ? 'original' : framing.aspect}>
      <h2 id="short-frame-heading" className="text-base font-semibold text-foreground">{text.heading}</h2>
      <div role="radiogroup" aria-labelledby="short-frame-heading" className="flex flex-wrap gap-2">
        {modes.map((mode) => (
          <Button
            key={mode}
            type="button"
            role="radio"
            aria-checked={framing.mode === mode}
            variant={framing.mode === mode ? 'default' : 'outline'}
            className="min-h-11"
            data-testid={`short-framing-${mode}`}
            onClick={() => choose(mode)}
          >
            {modeLabel(mode)}
          </Button>
        ))}
      </div>
      {framing.mode !== 'original' && (
        <div role="radiogroup" aria-label={text.shape} className="flex flex-wrap items-center gap-2">
          <span className="text-sm text-muted-foreground" aria-hidden="true">{text.shape}</span>
          {SHORT_ASPECTS.map((value) => (
            <Button
              key={value}
              type="button"
              role="radio"
              aria-checked={framing.aspect === value}
              variant={framing.aspect === value ? 'secondary' : 'outline'}
              size="sm"
              className="min-h-11 min-w-11"
              data-testid={`short-aspect-${value}`}
              onClick={() => chooseAspect(value)}
            >
              <span dir="ltr">{value.split(':').map((n) => formatInteger(lang, Number(n))).join(':')}</span>
            </Button>
          ))}
        </div>
      )}

      <div className="flex flex-col items-center gap-2">
        <span className="self-start text-xs font-medium uppercase tracking-wide text-muted-foreground">{text.preview}</span>
        <div
          data-testid="short-frame"
          className="relative w-full max-w-[18rem] overflow-hidden rounded-lg border border-border bg-[var(--fanous-color-surface)]"
          style={{ aspectRatio: frameAspect }}
        >
          {framing.mode === 'blur_fit' && src && (
            <video
              ref={backdropRef}
              src={src}
              muted
              playsInline
              preload="metadata"
              aria-hidden="true"
              tabIndex={-1}
              data-testid="short-frame-backdrop"
              className="absolute inset-0 h-full w-full scale-110 object-cover blur-xl brightness-90"
            />
          )}
          {framing.mode === 'blur_fit' && !src && poster && (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={poster} alt="" aria-hidden="true" className="absolute inset-0 h-full w-full scale-110 object-cover blur-xl" />
          )}
          {src ? (
            <video
              ref={videoRef}
              src={src}
              poster={poster}
              playsInline
              controls
              preload="metadata"
              data-testid="short-source-video"
              className="absolute inset-0 h-full w-full"
              style={{ objectFit: framing.mode === 'crop' ? 'cover' : 'contain', objectPosition: framing.mode === 'crop' ? `${cropX * 100}% 50%` : '50% 50%' }}
            />
          ) : poster ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={poster}
              alt=""
              data-testid="short-source-poster"
              className="absolute inset-0 h-full w-full"
              style={{ objectFit: framing.mode === 'crop' ? 'cover' : 'contain', objectPosition: framing.mode === 'crop' ? `${cropX * 100}% 50%` : '50% 50%' }}
            />
          ) : null}
          {safeZones && (
            <div aria-hidden="true" data-testid="short-safe-zones" className="pointer-events-none absolute inset-0">
              <div className="absolute inset-x-0 top-0 border-b border-dashed border-[var(--fanous-color-outline)] bg-[color-mix(in_srgb,var(--fanous-color-text-primary)_20%,transparent)]" style={{ height: `${SHORTS_SAFE_AREA.top * 100}%` }} />
              <div className="absolute inset-x-0 bottom-0 border-t border-dashed border-[var(--fanous-color-outline)] bg-[color-mix(in_srgb,var(--fanous-color-text-primary)_20%,transparent)]" style={{ height: `${SHORTS_SAFE_AREA.bottom * 100}%` }} />
              <div className="absolute end-0 border-s border-dashed border-[var(--fanous-color-outline)] bg-[color-mix(in_srgb,var(--fanous-color-text-primary)_20%,transparent)]" style={{ top: `${SHORTS_SAFE_AREA.top * 100}%`, bottom: `${SHORTS_SAFE_AREA.bottom * 100}%`, width: `${SHORTS_SAFE_AREA.end * 100}%` }} />
            </div>
          )}
        </div>

        {framing.mode === 'crop' && (
          <div
            ref={trackRef}
            dir="ltr"
            role="slider"
            tabIndex={0}
            aria-label={text.position}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(cropX * 100)}
            aria-valuetext={text.positionValue.replace('{percent}', percent)}
            data-testid="short-crop-track"
            className="relative h-11 w-full max-w-[18rem] cursor-ew-resize touch-none rounded-md bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onPointerDown={onTrackDown}
            onPointerMove={(event) => panning && setCropX(cropAt(event.clientX))}
            onPointerUp={() => setPanning(false)}
            onPointerCancel={() => setPanning(false)}
            onKeyDown={onTrackKey}
          >
            <div
              aria-hidden="true"
              data-testid="short-crop-window"
              className="absolute inset-y-1 rounded-sm border-2 border-primary bg-primary/20"
              style={{ left: `${cropX * (1 - windowShare) * 100}%`, width: `${windowShare * 100}%` }}
            />
          </div>
        )}
      </div>

      <label className="flex min-h-11 items-center gap-2 text-sm text-foreground">
        <input type="checkbox" checked={safeZones} onChange={(event) => setSafeZones(event.target.checked)} data-testid="short-safe-zones-toggle" className="h-4 w-4" />
        {text.safeZones}
      </label>
      <p className="text-sm text-muted-foreground" data-testid="short-output-size">
        {(output.reduced ? text.outputSmall : text.output)
          .replace('{width}', fullSize(output.width))
          .replace('{height}', fullSize(output.height))
          .replace('{fullWidth}', fullSize(frame.width))
          .replace('{fullHeight}', fullSize(frame.height))}
      </p>
    </section>
  );
}
