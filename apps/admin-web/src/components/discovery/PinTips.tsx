'use client';

/**
 * The card "!" and the tooltips of Discovery › Pins (owner rule 2026-12-09: every card has a "!" in
 * a circle, every tag, icon and colour has a tooltip; never the browser's title tooltip).
 *
 * A small stand-in for HelpCard/Tip of the card-help work (PR #2456, not merged yet): same look
 * (aun-help.css), same behaviour (hover with a mouse, focus, tap; Escape closes and keeps focus;
 * one open at a time), and the same `data-help` ids (discovery.*), so swapping in HelpCard/Tip once
 * #2456 lands is a rename. The text is the admin's own i18n, passed in.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { fitToViewport, releaseFit } from '../../../../../packages/fanous-tokens/nav/menu-fit.js';
import { placement } from '@/components/help/HelpTip';

const OPEN_EVENT = 'aun-help-open';
const HOVER_DELAY_MS = 250;

function usePopover() {
  const uid = useId();
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<{ left: number; width: number } | null>(null);
  const wrapRef = useRef<HTMLSpanElement>(null);
  const popRef = useRef<HTMLSpanElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clear = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  const show = useCallback(() => {
    clear();
    setPlace(placement(wrapRef.current));
    setOpen(true);
    document.dispatchEvent(new CustomEvent(OPEN_EVENT, { detail: uid }));
  }, [uid]);
  const hide = useCallback(() => {
    clear();
    setOpen(false);
  }, []);
  useLayoutEffect(() => {
    const pop = popRef.current;
    if (open) fitToViewport(pop);
    return () => releaseFit(pop);
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onOther = (e: Event) => {
      if ((e as CustomEvent<string>).detail !== uid) hide();
    };
    const onPointer = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) hide();
    };
    document.addEventListener(OPEN_EVENT, onOther);
    document.addEventListener('pointerdown', onPointer);
    return () => {
      document.removeEventListener(OPEN_EVENT, onOther);
      document.removeEventListener('pointerdown', onPointer);
    };
  }, [open, uid, hide]);
  useEffect(() => () => clear(), []);
  const hover = {
    onMouseEnter: () => {
      if (open || !window.matchMedia('(hover: hover) and (pointer: fine)').matches) return;
      clear();
      timer.current = setTimeout(show, HOVER_DELAY_MS);
    },
    onMouseLeave: () => {
      clear();
      if (open) timer.current = setTimeout(hide, 120);
    },
  };
  return { uid, open, show, hide, place, wrapRef, popRef, hover };
}

/**
 * A tag, icon or colour with its tooltip: the child becomes a focusable trigger (Tab reaches it),
 * the bubble names it (`label`) and says what it means (`text`).
 */
export function Tip({ label, text, 'data-help': help, children, className = '' }: { label: string; text: string; 'data-help': string; children: React.ReactNode; className?: string }) {
  const p = usePopover();
  const popId = `${p.uid}-tip`;
  return (
    <span
      ref={p.wrapRef}
      className={`aun-help relative ${className}`}
      style={{ marginInlineStart: 0 }}
      data-help={help}
      data-testid="pin-tip"
      {...p.hover}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && p.open) {
          e.stopPropagation();
          p.hide();
        }
      }}
    >
      <span
        role="button"
        tabIndex={0}
        aria-describedby={popId}
        aria-expanded={p.open}
        className="inline-flex rounded-full focus:outline-none focus-visible:ring-2 focus-visible:ring-focus"
        onFocus={(e) => { if (e.currentTarget.matches(':focus-visible')) p.show(); }}
        onBlur={p.hide}
        onClick={() => (p.open ? p.hide() : p.show())}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            if (p.open) p.hide();
            else p.show();
          }
        }}
      >
        {children}
      </span>
      <span
        ref={p.popRef}
        id={popId}
        role="tooltip"
        hidden={!p.open}
        className="aun-help-pop"
        style={p.place ? { left: p.place.left, right: 'auto', inlineSize: p.place.width } : undefined}
        data-testid="pin-tip-bubble"
      >
        <span className="aun-help-title block">{label}</span>
        <span className="aun-help-text block">{text}</span>
      </span>
    </span>
  );
}

/** The card's "!" at its top end corner: what the card is for. Put it first inside a `relative` card. */
export function CardBang({ title, text, 'data-help': help }: { title: string; text: string; 'data-help': string }) {
  const p = usePopover();
  const popId = `${p.uid}-card`;
  return (
    <span
      ref={p.wrapRef}
      className="aun-help top-3 end-3 z-10" style={{ position: 'absolute' }}
      data-help={help}
      data-testid="card-help"
      {...p.hover}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && p.open) {
          e.stopPropagation();
          p.hide();
        }
      }}
    >
      <span
        role="button"
        tabIndex={0}
        aria-label={title}
        aria-expanded={p.open}
        aria-controls={popId}
        className="aun-help-btn"
        data-testid="card-help-button"
        onFocus={(e) => { if (e.currentTarget.matches(':focus-visible')) p.show(); }}
        onBlur={p.hide}
        onClick={() => (p.open ? p.hide() : p.show())}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            if (p.open) p.hide();
            else p.show();
          }
        }}
      >
        <span aria-hidden="true">!</span>
      </span>
      <span
        ref={p.popRef}
        id={popId}
        role="tooltip"
        hidden={!p.open}
        className="aun-help-pop"
        style={p.place ? { left: p.place.left, right: 'auto', inlineSize: p.place.width } : undefined}
      >
        <span className="aun-help-title block">{title}</span>
        <span className="aun-help-text block">{text}</span>
      </span>
    </span>
  );
}
