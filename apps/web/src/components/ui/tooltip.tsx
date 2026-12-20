'use client';

import { cloneElement, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FocusEvent, type PointerEvent, type ReactElement, type Ref } from 'react';
import { createPortal } from 'react-dom';

const OPEN_DELAY_MS = 300;
/** Time to move from the control onto the tooltip (WCAG 1.4.13: it can be hovered) */
const CLOSE_DELAY_MS = 120;
const EDGE = 8;

interface TriggerProps {
  ref?: Ref<HTMLElement>;
  'aria-describedby'?: string;
  onPointerEnter?: (event: PointerEvent<HTMLElement>) => void;
  onPointerLeave?: (event: PointerEvent<HTMLElement>) => void;
  onPointerDown?: (event: PointerEvent<HTMLElement>) => void;
  onFocus?: (event: FocusEvent<HTMLElement>) => void;
  onBlur?: (event: FocusEvent<HTMLElement>) => void;
}

interface Props {
  /** The control's name: give it the same `aria-label` */
  label: string;
  /** More than the name, such as why the control can't be used now: read out as its description */
  hint?: string;
  /** One control that takes a ref */
  children: ReactElement<TriggerProps>;
}

/**
 * The site's tooltip for icon buttons: shown while a mouse is over the control or the keyboard is on
 * it, closed by Escape, a press or leaving. Touch has no hover, so nothing may be said only here.
 */
export function Tooltip({ label, hint, children }: Props) {
  const id = useId();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const after = useCallback((ms: number, element: HTMLElement | null) => {
    clearTimeout(timer.current);
    if (ms) timer.current = setTimeout(() => setAnchor(element), ms);
    else setAnchor(element);
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);

  useLayoutEffect(() => {
    if (!anchor || !box.current) {
      setPlace(null);
      return;
    }
    const at = anchor.getBoundingClientRect();
    const size = box.current.getBoundingClientRect();
    const left = Math.max(EDGE, Math.min(at.left + at.width / 2 - size.width / 2, window.innerWidth - size.width - EDGE));
    const above = at.top - size.height - 6;
    setPlace({ left, top: above >= EDGE ? above : at.bottom + 6 });
  }, [anchor, label, hint]);

  useEffect(() => {
    if (!anchor) return;
    const close = () => after(0, null);
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [anchor, after]);

  const own = children.props;
  return (
    <>
      {cloneElement(children, {
        ...(hint ? { 'aria-describedby': `${id}-hint` } : {}),
        onPointerEnter: (event) => {
          own.onPointerEnter?.(event);
          if (event.pointerType !== 'touch') after(OPEN_DELAY_MS, event.currentTarget);
        },
        onPointerLeave: (event) => { own.onPointerLeave?.(event); after(CLOSE_DELAY_MS, null); },
        onPointerDown: (event) => { own.onPointerDown?.(event); after(0, null); },
        onFocus: (event) => {
          own.onFocus?.(event);
          // The keyboard's focus only: a press, or a closed dialog handing focus back, shows nothing
          if (event.currentTarget.matches(':focus-visible')) after(0, event.currentTarget);
        },
        onBlur: (event) => { own.onBlur?.(event); after(0, null); },
      })}
      {hint && <span id={`${id}-hint`} hidden>{hint}</span>}
      {anchor && createPortal(
        <div
          ref={box}
          role="tooltip"
          onPointerEnter={() => clearTimeout(timer.current)}
          onPointerLeave={() => after(CLOSE_DELAY_MS, null)}
          className="fixed z-50 max-w-64 rounded-md border border-border bg-popover px-2 py-1 text-xs font-medium text-popover-foreground shadow-md"
          style={place ?? { left: 0, top: 0, visibility: 'hidden' }}
        >
          {label}
          {hint && <span className="block font-normal text-muted-foreground">{hint}</span>}
        </div>,
        document.body,
      )}
    </>
  );
}
