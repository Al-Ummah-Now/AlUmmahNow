/**
 * The shared tooltip's behaviour, framework-free so it is unit tested (wiki AUN-ADMIN-HELP, owner rule
 * 2026-12-09: every card has a "!" and every tag, icon, colour, bar and chart has a tooltip).
 *
 * One state machine for the card "!" (CardHelp), the tags, icons, colours and bars (Tip) and the chart
 * marks (ChartTips):
 *  - a mouse resting on it previews it (`hover`), leaving closes the preview;
 *  - keyboard focus shows it (`focus`) and focus leaving the trigger and the bubble closes it, so Tab
 *    walks on into the bubble's "Learn more" and out again: focus is never trapped;
 *  - a click, a tap, Enter or Space pins it (`pinned`) until the same again, Escape, a press outside,
 *    or focus leaving; a tap focuses first, so the tap that follows pins what the focus showed;
 *  - Escape closes it and puts focus back on the trigger; only one is open at a time.
 */

export type TipMode = 'closed' | 'hover' | 'focus' | 'pinned';

export type TipEvent = 'enter' | 'leave' | 'focus' | 'blur' | 'press' | 'escape' | 'outside' | 'other';

export function nextTipMode(mode: TipMode, event: TipEvent): TipMode {
  switch (event) {
    case 'enter':
      return mode === 'closed' ? 'hover' : mode;
    case 'leave':
      return mode === 'hover' ? 'closed' : mode;
    case 'focus':
      return mode === 'closed' || mode === 'hover' ? 'focus' : mode;
    case 'blur':
      return mode === 'focus' || mode === 'pinned' ? 'closed' : mode;
    case 'press':
      return mode === 'pinned' ? 'closed' : 'pinned';
    case 'escape':
    case 'outside':
    case 'other':
      return 'closed';
  }
}

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * Where the bubble goes, in viewport pixels (it is position: fixed in the top layer, so no card,
 * table scroller or frosted panel clips it). Below the anchor when it fits, else above when there is
 * more room there; hanging from the anchor's start edge in the reading direction; both edges keep the
 * gutter, and a bubble wider than the screen is narrowed to it. `maxHeight` caps it to the room on its
 * side (it scrolls inside).
 */
export function bubblePlacement(
  anchor: Box,
  size: { width: number; height: number },
  viewport: { width: number; height: number },
  rtl: boolean,
  opts: { gutter?: number; gap?: number; hang?: number } = {},
): { left: number; top: number; width: number; maxHeight: number; side: 'below' | 'above' } {
  const gutter = opts.gutter ?? 8;
  const gap = opts.gap ?? 8;
  const hang = opts.hang ?? 12;
  const width = Math.min(size.width, viewport.width - 2 * gutter);
  const wanted = rtl ? anchor.right + hang - width : anchor.left - hang;
  const left = Math.max(gutter, Math.min(wanted, viewport.width - gutter - width));
  const below = viewport.height - anchor.bottom - gap - gutter;
  const above = anchor.top - gap - gutter;
  const side = size.height <= below || below >= above ? 'below' : 'above';
  const room = Math.max(0, side === 'below' ? below : above);
  const height = Math.min(size.height, room);
  const top = side === 'below' ? anchor.bottom + gap : anchor.top - gap - height;
  return { left: Math.round(left), top: Math.round(top), width: Math.floor(width), maxHeight: Math.floor(room), side };
}

/** The next mark for the chart's arrow keys, in visual order (marks sorted by their left edge). */
export function nextMarkIndex(count: number, current: number, key: string, rtl: boolean): number | null {
  if (count === 0) return null;
  const last = count - 1;
  switch (key) {
    case 'ArrowRight':
      return Math.min(last, current + 1);
    case 'ArrowLeft':
      return Math.max(0, current - 1);
    case 'Home':
      return rtl ? last : 0;
    case 'End':
      return rtl ? 0 : last;
    default:
      return null;
  }
}
