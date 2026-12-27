'use client';

/**
 * A player's frame: as wide as its column, but never so tall that its controls leave the screen. It keeps the video's
 * shape, so a vertical video gets a narrower frame in the middle of the column.
 */
import { forwardRef, useImperativeHandle, useLayoutEffect, useRef, useState, type HTMLAttributes } from 'react';
import { takenByPage } from '@/lib/video/player-room';

export interface FitFrameProps extends HTMLAttributes<HTMLDivElement> {
  /** Width over height */
  ratio: number;
  [data: `data-${string}`]: unknown;
}

export const FitFrame = forwardRef<HTMLDivElement, FitFrameProps>(function FitFrame({ ratio, style, className = '', ...rest }, outer) {
  const ref = useRef<HTMLDivElement>(null);
  useImperativeHandle(outer, () => ref.current!, []);
  const [taken, setTaken] = useState(0);
  // Before the paint: the frame never shows at another size first
  useLayoutEffect(() => {
    const measure = () => {
      if (ref.current) setTaken(takenByPage(ref.current));
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);
  return (
    // svh: a phone browser's bars sliding away do not resize the player while the page scrolls
    <div ref={ref} {...rest} className={`mx-auto w-full ${className}`} style={{ aspectRatio: ratio, maxWidth: `calc((100svh - ${taken}px) * ${ratio})`, ...style }} />
  );
});
