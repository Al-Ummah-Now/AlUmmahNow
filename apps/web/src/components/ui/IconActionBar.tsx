'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { MoreHorizontal, type LucideIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Tooltip } from '@/components/ui/tooltip';

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

/** Every icon button of a bar: 2.75rem (44px, the touch target; more with larger text), with 4px between them */
const SIZE_REM = 2.75;
const SIZE = SIZE_REM * 16;
const GAP = 4;
/** theme/system.css gives buttons in main their own height (36px), so this one must win */
const BOX = 'size-11 min-h-11!';

export interface IconAction {
  id: string;
  icon: LucideIcon;
  /** Its accessible name, its tooltip, and its text in the More menu */
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  /** Why it can't be used now */
  hint?: string;
  busy?: boolean;
  testId?: string;
}

/** One icon button. While disabled it still takes focus, so its name and the reason can be read. */
export function IconActionButton({ action }: { action: IconAction }) {
  const { icon: Icon, label, disabled, hint, busy, onSelect, testId } = action;
  return (
    <Tooltip label={label} hint={disabled ? hint : undefined}>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className={`${BOX} aria-disabled:cursor-not-allowed aria-disabled:text-[var(--fanous-c-button-ghost-disabled-text)] aria-disabled:hover:bg-transparent`}
        aria-label={label}
        aria-disabled={disabled || undefined}
        aria-busy={busy || undefined}
        data-testid={testId}
        onClick={() => { if (!disabled) onSelect(); }}
      >
        <Icon aria-hidden className={`size-5 ${busy ? 'animate-pulse' : ''}`} />
      </Button>
    </Tooltip>
  );
}

/** How many of `count` buttons fit in `width` (one slot goes to More when not all do). */
export function iconsThatFit(count: number, width: number, size: number = SIZE): number {
  const slots = Math.floor((width + GAP) / (size + GAP));
  return slots >= count ? count : Math.max(0, slots - 1);
}

interface Props {
  label: string;
  moreLabel: string;
  /** In their one standard order, the most used first: the last ones go to More where there is no room */
  actions: IconAction[];
  /** What belongs to the selection, at the bar's end */
  children?: ReactNode;
  testId?: string;
}

/**
 * A row of icon actions, each with a tooltip. The ones that don't fit are in a More menu, the only
 * place their labels show as text.
 */
export function IconActionBar({ label, moreLabel, actions, children, testId }: Props) {
  const room = useRef<HTMLDivElement>(null);
  const menuOpen = useRef(false);
  const [width, setWidth] = useState(0);
  const [size, setSize] = useState(SIZE);
  const measure = useCallback(() => {
    // An open menu locks the page scroll: a refit for the scrollbar's width would unmount More under it
    if (menuOpen.current || !room.current) return;
    setWidth(room.current.clientWidth);
    setSize(SIZE_REM * (parseFloat(getComputedStyle(document.documentElement).fontSize) || 16));
  }, []);
  // A selection's count takes room from the icons: fitted before the browser paints. The observer tells a moment later;
  // until then the icons ran over the count and Clear, and then went from under the finger
  useIsomorphicLayoutEffect(measure);
  useIsomorphicLayoutEffect(() => {
    if (!room.current || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(room.current);
    return () => observer.disconnect();
  }, [measure]);
  // Not measured yet: all of them
  const fit = width ? iconsThatFit(actions.length, width, size) : actions.length;
  const rest = actions.slice(fit);

  return (
    <div role="group" aria-label={label} data-testid={testId} className="flex items-center gap-2 rounded-md border border-border bg-card p-1">
      <div ref={room} className="flex min-w-0 flex-1 items-center" style={{ gap: GAP }}>
        {actions.slice(0, fit).map((action) => <IconActionButton key={action.id} action={action} />)}
        {rest.length > 0 && (
          <DropdownMenu onOpenChange={(open) => { menuOpen.current = open; }}>
            <Tooltip label={moreLabel}>
              <DropdownMenuTrigger asChild>
                <Button type="button" variant="ghost" size="icon" className={BOX} aria-label={moreLabel} data-testid={testId && `${testId}-more`}>
                  <MoreHorizontal aria-hidden className="size-5" />
                </Button>
              </DropdownMenuTrigger>
            </Tooltip>
            <DropdownMenuContent align="end" aria-label={moreLabel}>
              {rest.map(({ id, icon: Icon, label: name, disabled, hint, onSelect, testId: itemTestId }) => (
                <DropdownMenuItem key={id} disabled={disabled} data-testid={itemTestId} className="min-h-11"
                  // After the menu has closed and given its focus back, so a dialog it opens keeps it
                  onSelect={() => { window.setTimeout(onSelect, 0); }}>
                  <Icon aria-hidden />
                  <span>{name}{disabled && hint && <span className="block text-xs">{hint}</span>}</span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      {children}
    </div>
  );
}
