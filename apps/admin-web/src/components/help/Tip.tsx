'use client';

/**
 * The shared tooltip (owner rule 2026-12-09: "all cards should have ! in a circle showing tooltip and
 * linking to admin help, all tags, icons, colors, progress bars, charts should have tooltips").
 *
 * - CardHelp: the "!" in a circle at a card's top end corner (HelpCard puts it there). A focusable
 *   role="button" span (a disabled settings fieldset must not disable it), named "About this card: …".
 * - Tip: makes a tag, icon, colour swatch or bar its own trigger (focusable, described by the text).
 * - ChartTips: one bubble for a chart's marks (`data-tip` on each bar or point): hover, focus, tap,
 *   and the arrow keys move between marks.
 *
 * All three show the same solid bubble (aun-help.css `.aun-tip-pop`) in the top layer (popover API),
 * so no card, scrolling table or frosted panel clips it: one or two plain sentences from admin i18n
 * (`helpItems.<area>.<name>.tip`), an optional line of live figures, and "Learn more" to the card's
 * section of the admin guide, through the help-id registry (lib/help/ids.ts). Behaviour: tip-model.ts.
 * Never the browser's title tooltip.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useLanguage } from '@/i18n/I18nProvider';
import { isolateLatin } from './bidi';
import { helpHref, helpText, type HelpId } from '@/lib/help/ids';
import { bubblePlacement, nextMarkIndex, nextTipMode, type TipEvent, type TipMode } from './tip-model';

const OPEN_EVENT = 'aun-tip-open';
const HOVER_OPEN_MS = 300;
const HOVER_CLOSE_MS = 150;

/** Whether the popover is in the top layer; a browser without the popover API (or :popover-open) says no. */
function popoverOpen(pop: HTMLElement): boolean {
  try {
    return pop.matches(':popover-open');
  } catch {
    return false;
  }
}

const canHover = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(hover: hover) and (pointer: fine)').matches;

/** The bubble's state and the handlers its wrapper needs; `anchor` is what the bubble hangs from. */
function useTip(anchorOf: () => Element | null) {
  const uid = useId();
  const [mode, setMode] = useState<TipMode>('closed');
  const modeRef = useRef<TipMode>('closed');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wrapRef = useRef<HTMLElement | null>(null);
  const popRef = useRef<HTMLSpanElement | null>(null);

  const clear = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  const send = useCallback(
    (event: TipEvent) => {
      clear();
      const next = nextTipMode(modeRef.current, event);
      if (next === modeRef.current) return;
      if (modeRef.current === 'closed') document.dispatchEvent(new CustomEvent(OPEN_EVENT, { detail: uid }));
      modeRef.current = next;
      setMode(next);
    },
    [uid],
  );

  // Shown: into the top layer, then placed against its anchor (again on scroll and resize)
  useLayoutEffect(() => {
    const pop = popRef.current;
    if (!pop) return;
    if (mode === 'closed') {
      if (popoverOpen(pop)) pop.hidePopover?.();
      pop.removeAttribute('data-open');
      return;
    }
    pop.setAttribute('data-open', '');
    if (typeof pop.showPopover === 'function' && !popoverOpen(pop)) {
      try {
        pop.showPopover();
      } catch {
        // Not connected yet: the data-open fallback shows it
      }
    }
    const place = () => {
      const a = anchorOf();
      if (!a) return;
      const rtl = getComputedStyle(wrapRef.current ?? pop).direction === 'rtl';
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      pop.style.maxHeight = '';
      pop.style.inlineSize = `${Math.min(20 * rem, document.documentElement.clientWidth - 16)}px`;
      const vv = window.visualViewport;
      const p = bubblePlacement(a.getBoundingClientRect(), { width: pop.offsetWidth, height: pop.offsetHeight }, { width: document.documentElement.clientWidth, height: vv?.height ?? window.innerHeight }, rtl);
      Object.assign(pop.style, { left: `${p.left}px`, top: `${p.top}px`, right: 'auto', bottom: 'auto', inlineSize: `${p.width}px`, maxHeight: `${p.maxHeight}px` });
      pop.dataset.side = p.side;
    };
    place();
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  }, [mode, anchorOf]);

  // Another tip opened, or a press outside: close this one
  useEffect(() => {
    if (mode === 'closed') return;
    const onOther = (e: Event) => {
      if ((e as CustomEvent<string>).detail !== uid) send('other');
    };
    const onPointer = (e: PointerEvent) => {
      if (!inside(e.target as Node)) send('outside');
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') send('escape');
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener(OPEN_EVENT, onOther);
    document.addEventListener('pointerdown', onPointer);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener(OPEN_EVENT, onOther);
      document.removeEventListener('pointerdown', onPointer);
    };
  }, [mode, uid, send]);

  useEffect(() => () => clear(), []);

  /** The trigger and its bubble count as one: the bubble may sit beside the trigger, not in it. */
  const inside = (node: Node | null) => !!node && (!!wrapRef.current?.contains(node) || !!popRef.current?.contains(node));
  const wrapHandlers = {
    onMouseEnter: () => {
      if (!canHover()) return;
      clear();
      if (modeRef.current === 'closed') timer.current = setTimeout(() => send('enter'), HOVER_OPEN_MS);
    },
    onMouseLeave: () => {
      clear();
      if (modeRef.current === 'hover') timer.current = setTimeout(() => send('leave'), HOVER_CLOSE_MS);
    },
    onBlur: (e: React.FocusEvent) => {
      if (!inside(e.relatedTarget as Node | null)) send('blur');
    },
  };
  return { uid, mode, send, wrapRef, popRef, wrapHandlers };
}

/**
 * The bubble itself: title, text, live figures, "Learn more". A span, so it may sit inside a <p>.
 * `handlers` keep it open while the pointer or focus is on it when it sits beside its trigger.
 */
function Bubble({
  id,
  popRef,
  title,
  text,
  detail,
  href,
  testId,
  handlers,
}: {
  id: string;
  popRef: React.RefObject<HTMLSpanElement | null>;
  title?: string;
  text?: string;
  detail?: readonly string[];
  href?: string;
  testId: string;
  handlers?: React.HTMLAttributes<HTMLSpanElement>;
}) {
  const { t } = useLanguage();
  return (
    <span
      {...handlers}
      ref={popRef}
      id={`${id}-pop`}
      // A manual popover: in the top layer while open, never light-dismissed behind our back
      popover="manual"
      className="aun-help-pop aun-tip-pop"
      data-testid={testId}
    >
      {title && <span className="aun-help-title" id={`${id}-title`}>{isolateLatin(title)}</span>}
      <span className="aun-help-text" id={`${id}-text`}>
        {text && <span className="block">{isolateLatin(text)}</span>}
        {detail?.map((line, i) => (
          <span key={i} className="aun-tip-detail" data-testid="tip-detail">{line}</span>
        ))}
      </span>
      {href && (
        <a className="aun-help-more" href={href} data-testid="tip-more">
          {t('adminHelp.learnMore')}
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" data-help-exempt="arrow inside the Learn more link">
            <path d="M5 12h14M13 6l6 6-6 6" />
          </svg>
        </a>
      )}
    </span>
  );
}

const onKeys = (mode: TipMode, send: (e: TipEvent) => void, trigger: () => HTMLElement | null) => (e: React.KeyboardEvent) => {
  if (e.key === 'Escape' && mode !== 'closed') {
    e.stopPropagation();
    // Focus back on the trigger first (from "Learn more" that would reopen it), then close
    trigger()?.focus();
    send('escape');
  }
};

/** The "!" in a circle: what the card shows, and "Learn more" to its section of the admin guide. */
export function CardHelp({ id }: { id: HelpId }) {
  const { t } = useLanguage();
  const btnRef = useRef<HTMLSpanElement>(null);
  const anchor = useCallback(() => btnRef.current, []);
  const { uid, mode, send, wrapRef, popRef, wrapHandlers } = useTip(anchor);
  const label = t(helpText(id, 'label'));
  return (
    <span
      ref={wrapRef as React.RefObject<HTMLSpanElement>}
      className="aun-card-help"
      data-testid="card-help"
      data-help-id={id}
      data-tip-state={mode}
      {...wrapHandlers}
      onKeyDown={onKeys(mode, send, () => btnRef.current)}
    >
      <span
        ref={btnRef}
        role="button"
        tabIndex={0}
        className="aun-card-help-btn"
        aria-label={t('help.ui.cardLabel', { label })}
        aria-expanded={mode !== 'closed'}
        aria-controls={`${uid}-pop`}
        aria-describedby={`${uid}-text`}
        data-testid="card-help-button"
        onFocus={() => send('focus')}
        onClick={(e) => {
          e.preventDefault();
          send('press');
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            send('press');
          }
        }}
      >
        {/* The "!" is drawn by aun-help.css (::after), so the card's text stays its own */}
      </span>
      <Bubble id={uid} popRef={popRef} title={label} text={t(helpText(id, 'tip'))} href={helpHref(id)} testId="card-help-pop" />
    </span>
  );
}

/** Not td or th: the bubble sits beside its trigger, and nothing but cells may sit in a row. */
type TipTag = 'span' | 'p' | 'div' | 'li' | 'dt' | 'dd';

/**
 * A tag, icon, colour or bar that explains itself: the element itself becomes the trigger (focusable,
 * described by the bubble's text). `help` gives the text and the "Learn more" target; `detail` adds
 * live figures ("$12.40 of $50.00, 25%"); `text` alone is for a figure with no guide entry.
 * The bubble is the trigger's next sibling, never inside it, so the tag's own text stays its text
 * (tests and assistive tech read "Queued", not "Queued" plus the tooltip); Tab from the trigger
 * reaches its "Learn more" while it is open. Where a sibling <span> is not allowed: a <dt> or <dd>
 * gets its bubble in a <dd> of its own after it (a <dl> group holds only <dt> and <dd>), and an <li>
 * holds its bubble as its last child (a list holds only <li>; the closed popover is not rendered, so
 * the item's visible and spoken text stays its own).
 */
export function Tip({
  help,
  detail,
  text,
  icon = false,
  as = 'span',
  className,
  children,
  ...rest
}: {
  help?: HelpId;
  detail?: string | readonly (string | null | undefined | false)[];
  text?: string;
  /** An icon, a bare colour or a bar: it has no text of its own, so it is role="img", named by the help
   *  label and its detail ("Share of the budget: $12.40 of $50.00"), unless aria-label names it */
  icon?: boolean;
  as?: TipTag;
  className?: string;
  children?: React.ReactNode;
} & Omit<React.HTMLAttributes<HTMLElement>, 'title' | 'children' | 'className'> & Record<`data-${string}`, string | number | boolean | undefined>) {
  const { t } = useLanguage();
  const hostRef = useRef<HTMLElement | null>(null);
  const anchor = useCallback(() => hostRef.current, []);
  const { uid, mode, send, wrapRef, popRef, wrapHandlers } = useTip(anchor);
  const lines = (Array.isArray(detail) ? detail : [detail]).filter((l): l is string => typeof l === 'string' && l !== '');
  const Tag = as as 'span';
  const bubbleHandlers: React.HTMLAttributes<HTMLSpanElement> = {
    onMouseEnter: wrapHandlers.onMouseEnter,
    onMouseLeave: wrapHandlers.onMouseLeave,
    onBlur: wrapHandlers.onBlur,
    onKeyDown: (e) => {
      if (e.key === 'Escape') onKeys(mode, send, () => hostRef.current)(e);
    },
  };
  const bubble = (
    <Bubble
      id={uid}
      popRef={popRef}
      title={help ? t(helpText(help, 'label')) : undefined}
      text={help ? t(helpText(help, 'tip')) : text}
      detail={help && text ? [text, ...lines] : lines}
      href={help ? helpHref(help) : undefined}
      testId="tip-pop"
      handlers={bubbleHandlers}
    />
  );
  return (
    <>
    <Tag
      className={`aun-tip ${className ?? ''}`}
      {...(rest as React.HTMLAttributes<HTMLSpanElement>)}
      ref={(el: HTMLSpanElement | null) => {
        hostRef.current = el;
        wrapRef.current = el;
      }}
      tabIndex={0}
      aria-describedby={`${uid}-text`}
      data-tip-help={help}
      data-tip-state={mode}
      {...(icon ? { role: 'img', 'aria-label': rest['aria-label'] ?? [help ? t(helpText(help, 'label')) : text, lines.join(t('common.sep'))].filter(Boolean).join(': ') } : {})}
      {...wrapHandlers}
      onFocus={(e: React.FocusEvent) => {
        if (e.target === hostRef.current) send('focus');
      }}
      onClick={(e: React.MouseEvent) => {
        // A link or button inside the tag does its own thing, and so does a press inside an <li>'s own bubble
        if (((e.target as Element).closest('a,button') || (e.target as Element).closest('.aun-help-pop')) && e.target !== hostRef.current) return;
        send('press');
      }}
      onKeyDown={(e: React.KeyboardEvent) => {
        if (e.key === 'Escape') onKeys(mode, send, () => hostRef.current)(e);
        else if ((e.key === 'Enter' || e.key === ' ') && e.target === hostRef.current) {
          e.preventDefault();
          send('press');
        }
      }}
    >
      {children}
      {as === 'li' && bubble}
    </Tag>
    {as === 'dt' || as === 'dd' ? <dd className="aun-tip-dd">{bubble}</dd> : as === 'li' ? null : bubble}
    </>
  );
}

/**
 * One bubble for a chart's marks: every element with `data-tip` (its lines joined by "\n") inside is a
 * mark. A mouse resting on a mark, keyboard focus or a tap shows its figures; the arrow keys, Home and
 * End move between the marks in the order they are drawn. The marks carry tabIndex (one 0, the rest -1).
 */
export function ChartTips({
  help,
  children,
  className,
  testId,
  as: Tag = 'div',
  ...rest
}: {
  help?: HelpId;
  children?: React.ReactNode;
  className?: string;
  testId?: string;
  /** span when the chart sits in a line of text (a table cell, a summary) */
  as?: 'div' | 'span';
  role?: string;
  'aria-label'?: string;
}) {
  const { t, isRTL } = useLanguage();
  const [mark, setMark] = useState<Element | null>(null);
  const anchor = useCallback(() => mark, [mark]);
  const { uid, mode, send, wrapRef, popRef } = useTip(anchor);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const marks = () =>
    Array.from(wrapRef.current?.querySelectorAll<SVGElement | HTMLElement>('[data-tip]') ?? [])
      .filter((m) => m.getClientRects().length > 0)
      .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
  const markOf = (target: EventTarget | null) => (target instanceof Element ? target.closest('[data-tip]') : null);

  const lines = (mark?.getAttribute('data-tip') ?? '').split('\n').filter(Boolean);
  return (
    <Tag
      {...rest}
      ref={wrapRef as React.RefObject<HTMLDivElement>}
      className={`aun-chart-tips ${className ?? ''}`}
      data-testid={testId}
      data-tip-state={mode}
      onPointerOver={(e) => {
        if (e.pointerType !== 'mouse' || !canHover()) return;
        const m = markOf(e.target);
        if (!m) return;
        if (hoverTimer.current) clearTimeout(hoverTimer.current);
        hoverTimer.current = setTimeout(() => {
          setMark(m);
          send('enter');
        }, mode === 'closed' ? HOVER_OPEN_MS : 0);
      }}
      onPointerLeave={() => {
        if (hoverTimer.current) clearTimeout(hoverTimer.current);
        if (mode === 'hover') send('leave');
      }}
      onFocus={(e) => {
        const m = markOf(e.target);
        if (m) {
          setMark(m);
          send('focus');
        }
      }}
      onBlur={(e) => {
        if (!wrapRef.current?.contains(e.relatedTarget as Node | null)) send('blur');
      }}
      onClick={(e) => {
        const m = markOf(e.target);
        if (!m) return;
        // A tap on a mark shows its figures: it never also toggles a disclosure the chart sits in
        e.preventDefault();
        if (m !== mark) {
          setMark(m);
          if (mode === 'pinned') return;
        }
        send('press');
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && mode !== 'closed') {
          e.stopPropagation();
          (mark as HTMLElement | null)?.focus?.();
          send('escape');
          return;
        }
        const m = markOf(e.target);
        if (!m) return;
        const all = marks();
        const at = all.indexOf(m as SVGElement);
        const next = nextMarkIndex(all.length, at, e.key, isRTL);
        if (next === null || next === at) return;
        e.preventDefault();
        for (const x of all) x.setAttribute('tabindex', '-1');
        all[next]!.setAttribute('tabindex', '0');
        (all[next] as HTMLElement).focus();
      }}
    >
      {children}
      <Bubble id={uid} popRef={popRef} title={help ? t(helpText(help, 'label')) : undefined} detail={lines} href={help ? helpHref(help) : undefined} testId="chart-tip-pop" />
    </Tag>
  );
}

/**
 * The name of a control that shows only an icon (a header button, a collapsed nav link) as its
 * tooltip. The control is its own trigger, so the tooltip adds no tab stop and nothing nests in it:
 * a resting mouse or keyboard focus (not a click's focus) shows the name, and leaving, Escape or
 * pressing the control closes it. The control's aria-label already names it, so the bubble is not
 * read again. `on: false` leaves the control alone (its text is on screen).
 *
 *   const tip = useControlTip(label);
 *   <button aria-label={label} {...tip.props}>…</button>{tip.bubble}
 */
/** `detail`: more lines under the label (a cell's UTC time under its local time). */
export function useControlTip(label: string, on = true, detail?: readonly string[]) {
  const ctlRef = useRef<HTMLElement | null>(null);
  const anchor = useCallback(() => ctlRef.current, []);
  const { uid, mode, send, wrapRef, popRef, wrapHandlers } = useTip(anchor);
  if (!on) return { props: {}, bubble: null, textId: undefined };
  const props = {
    ref: (el: HTMLElement | null) => {
      ctlRef.current = el;
      wrapRef.current = el;
    },
    'data-tip-state': mode,
    onMouseEnter: wrapHandlers.onMouseEnter,
    onMouseLeave: wrapHandlers.onMouseLeave,
    onBlur: wrapHandlers.onBlur,
    onFocus: (e: React.FocusEvent<HTMLElement>) => {
      let visible = true;
      try {
        visible = e.currentTarget.matches(':focus-visible');
      } catch {
        // A browser without :focus-visible shows it on every focus
      }
      if (visible) send('focus');
    },
    onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => {
      if (e.key === 'Escape' && mode !== 'closed') {
        e.stopPropagation();
        send('escape');
      }
    },
    onClickCapture: () => {
      if (mode !== 'closed') send('escape');
    },
  };
  const bubble = <Bubble id={uid} popRef={popRef} text={label} detail={detail} testId="control-tip-pop" handlers={{ onMouseEnter: wrapHandlers.onMouseEnter, onMouseLeave: wrapHandlers.onMouseLeave }} />;
  return { props, bubble, textId: `${uid}-text` };
}

/** useControlTip for a control rendered in a list or a map: `children` gets the props to spread on it. */
export function ControlTip({ label, on = true, children }: { label: string; on?: boolean; children: (props: ReturnType<typeof useControlTip>['props']) => React.ReactNode }) {
  const tip = useControlTip(label, on);
  return (
    <>
      {children(tip.props)}
      {tip.bubble}
    </>
  );
}
