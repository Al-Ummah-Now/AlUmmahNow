'use client';

/** Over the player: the boxes of the moment that is shown. One that can be changed is dragged, or moved with the arrow keys; its corner changes its size. */
import { useEffect, useRef, useState, type PointerEvent, type RefObject } from 'react';
import type { Box } from '@/lib/api/blur-women-types';
import { keyOnBox, moveBox, pictureIn, sizeBox } from '@/lib/blur-box';

export interface ShownBox {
  key: string;
  label: string;
  /** Shown on the box itself */
  mark: string;
  box: Box;
  onChange?: (box: Box) => void;
  /** Where it is, in words, for who moves it with the keys and does not see it */
  say?: (box: Box) => string;
}

/** So high is the label of a box, in pixels */
const LABEL = 24;
/** The handle that changes its size: what is seen of it, beside the corner so that a small box stays free, and what a finger can take hold of */
const DOT = 16;
const GRIP = 44;

export function BoxLayer({ player, video, boxes, hintId }: { player: RefObject<HTMLDivElement | null>; video: HTMLVideoElement | null; boxes: ShownBox[]; hintId: string }) {
  const [place, setPlace] = useState({ left: 0, top: 0, width: 0, height: 0 });
  const [room, setRoom] = useState({ width: 0, height: 0 });
  const [said, setSaid] = useState('');
  const held = useRef<{ key: string; size: boolean; x: number; y: number; box: Box } | null>(null);
  useEffect(() => {
    const root = player.current;
    if (!root || !video) return undefined;
    const measure = () => {
      const [outer, inner] = [root.getBoundingClientRect(), video.getBoundingClientRect()];
      const at = pictureIn(inner, { width: video.videoWidth, height: video.videoHeight });
      setPlace({ ...at, left: at.left + inner.left - outer.left, top: at.top + inner.top - outer.top });
      setRoom({ width: outer.width, height: outer.height });
    };
    measure();
    const watch = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    watch?.observe(video);
    video.addEventListener('loadedmetadata', measure);
    video.addEventListener('resize', measure);
    return () => {
      watch?.disconnect();
      video.removeEventListener('loadedmetadata', measure);
      video.removeEventListener('resize', measure);
    };
  }, [player, video]);

  const take = (e: PointerEvent<HTMLElement>, one: ShownBox) => {
    if (!one.onChange || e.button > 0) return;
    e.preventDefault();
    e.currentTarget.focus();
    e.currentTarget.setPointerCapture(e.pointerId);
    held.current = { key: one.key, size: (e.target as HTMLElement).dataset.corner !== undefined, x: e.clientX, y: e.clientY, box: one.box };
  };
  const drag = (e: PointerEvent<HTMLElement>, one: ShownBox) => {
    const from = held.current;
    if (from?.key !== one.key || !place.width || !place.height) return;
    one.onChange!((from.size ? sizeBox : moveBox)(from.box, (e.clientX - from.x) / place.width, (e.clientY - from.y) / place.height));
  };
  const release = () => { held.current = null; };

  return (
    // Left is left in both languages, as in the picture
    <div dir="ltr" className="pointer-events-none absolute" style={place} data-testid="women-boxes">
      <span role="status" className="sr-only" data-testid="women-box-said">{said}</span>
      {boxes.map((one) => {
        const [x0, y0, x1, y1] = one.box;
        const style = { left: `${x0 * 100}%`, top: `${y0 * 100}%`, width: `${(x1 - x0) * 100}%`, height: `${(y1 - y0) * 100}%` };
        // Beside the box, as on a tall video on a phone it would cover who is in it: above, or below, and inside only where neither has room
        // What is free beside it, to the right and below; the handle has its place there first
        const free = { x: room.width - place.left - x1 * place.width, y: room.height - place.top - y1 * place.height };
        const handle = one.onChange ? DOT : 0;
        const side = place.top + y0 * place.height >= LABEL ? 'bottom-full' : free.y >= LABEL + handle ? 'top-full' : 'top-0';
        // At the edge of the player the grip goes inwards, and the dot alone stays outside: past it is the rest of the page
        const [inX, inY] = [free.x, free.y].map((v) => Math.min(GRIP - DOT, Math.max(0, GRIP - DOT - v)));
        const tag = <span aria-hidden="true" data-side={side} style={side === 'top-full' ? { marginTop: handle } : undefined} className={`absolute ${x0 > 0.5 ? 'end-0' : 'start-0'} ${side} whitespace-nowrap bg-accent px-1.5 text-sm font-semibold text-on-accent`}>{one.mark}</span>;
        if (!one.onChange) return <div key={one.key} className="absolute border-2 border-accent" style={style} data-testid="women-person-box">{tag}</div>;
        return (
          <div
            key={one.key}
            // A screen reader keeps the arrow keys for itself in anything less
            role="application"
            tabIndex={0}
            aria-label={one.label}
            aria-describedby={hintId}
            className="pointer-events-auto absolute cursor-move touch-none border-2 border-accent bg-accent/20 focus:outline-none focus-visible:ring-2 focus-visible:ring-focus"
            style={style}
            onPointerDown={(e) => take(e, one)}
            onPointerMove={(e) => drag(e, one)}
            onPointerUp={release}
            onPointerCancel={release}
            onKeyDown={(e) => {
              const next = keyOnBox(one.box, e.key, e.shiftKey);
              if (!next) return;
              e.preventDefault();
              one.onChange!(next);
              setSaid(one.say?.(next) ?? '');
            }}
            data-testid="women-box"
          >
            {tag}
            <span aria-hidden="true" data-corner="" className="absolute cursor-nwse-resize" style={{ left: '100%', top: '100%', width: GRIP, height: GRIP, marginLeft: -inX!, marginTop: -inY! }} data-testid="women-corner">
              <span className="pointer-events-none absolute rounded-full border-2 border-accent bg-surface" style={{ left: inX, top: inY, width: DOT, height: DOT }} />
            </span>
          </div>
        );
      })}
    </div>
  );
}
