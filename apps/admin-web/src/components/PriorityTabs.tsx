'use client';

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useTransition, type KeyboardEvent, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import Link from '@/components/AppLink';
import { NavProgress } from '@/components/NavProgress';
import { ListLink } from '@/components/list/ListLink';
import { noteMove, onTopOfMove, tabParams } from '@/lib/list/pending-address';
import { useLanguage } from '@/i18n/I18nProvider';
import { fitToViewport } from '../../../../packages/fanous-tokens/nav/menu-fit.js';

/**
 * One row of tabs (links, or buttons with `onSelect`) that never cuts a tab at the edge and never wraps (owner rule, #1669; the
 * videos site's components/ui/PriorityStrip): as many tabs as fit, measured at run time, the rest
 * in a "More ▾" menu at the row's end, and the current tab always in the row (when it would be in
 * the menu it takes the row's last slot). The menu is the shared header menu (aun-menu: frosted,
 * kept on screen), a real menu for keyboards and screen readers. It hangs from More on phones too, where a header
 * menu is a sheet under the header.
 */

/**
 * Focus without the keyboard ring (after a pointer pick): `focusVisible: false` where the browser
 * has it, and `data-pointer-focus` (globals.css hides the ring) until a key is pressed or it blurs
 */
function focusQuietly(el: HTMLElement) {
  el.setAttribute('data-pointer-focus', '');
  const clear = () => {
    el.removeAttribute('data-pointer-focus');
    el.removeEventListener('blur', clear);
    el.removeEventListener('keydown', clear);
  };
  el.addEventListener('blur', clear);
  el.addEventListener('keydown', clear);
  el.focus({ preventScroll: true, focusVisible: false } as FocusOptions);
}

/**
 * Before the widths are known (the server's page, until it hydrates; for good without JavaScript) the row is one
 * scrolling line of working links (#1972), and only More, not known to be needed yet, is out of sight and out of the row
 */
const MEASURING_ROW = 'overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden';

/**
 * A count pill in the menu: the page's surface colour is the menu's own in dark themes, so there it is a tint of the
 * row's text (pills marked data-pill="plain"), and a red one a tint of red behind the row's text (data-pill="danger":
 * the light page's red fill is the menu's own colour, and red digits on red are too faint in dark themes).
 */
const MENU_PILL =
  '[&_[data-pill=plain]]:bg-[color-mix(in_srgb,currentColor_16%,transparent)] [&_[data-pill=plain]]:text-[inherit] [&_[data-pill=danger]]:bg-[color-mix(in_srgb,var(--danger-fg)_24%,transparent)] [&_[data-pill=danger]]:text-[inherit]';

export interface PriorityTab {
  id: string;
  label: string;
  /** A link tab; without it the tab is a button that calls `onSelect` (state, not a page) */
  href?: string;
  current: boolean;
  /** Shown after the label in the row and the menu (a count badge) */
  extra?: ReactNode;
  /** Changes when `extra` takes another width (a count that loaded): the row is measured again */
  extraKey?: string;
  /** True while this tab's count or label is still loading (propagated to the strip and More when overflowed) */
  busy?: boolean;
}

interface PriorityTabsProps {
  tabs: PriorityTab[];
  /** The nav's accessible name */
  label: string;
  /** Classes of one tab and of More; the current one adds `currentClassName` */
  tabClassName: string;
  currentClassName: string;
  idleClassName: string;
  /** Classes of the nav (border, margin) */
  className?: string;
  /** Classes of the row of tabs (gap) */
  rowClassName?: string;
  testId?: string;
  /** Test ids of the tabs: `<prefix><id>` (a string: server pages render this) */
  tabTestIdPrefix?: string;
  /** Tabs without `href`: a press in the row or the menu (the row's buttons say aria-pressed) */
  onSelect?: (id: string) => void;
  /** Buttons that set a list's filters (a view in the URL): the current one says aria-current, as a link does */
  currentButtons?: boolean;
  /**
   * A mark after "More" from the ids of the tabs now in its menu, so a tab's own mark (unsaved changes, a value to
   * fix) still shows when the tab does not fit in the row
   */
  moreExtra?: (menuIds: readonly string[]) => ReactNode;
}

/**
 * Look up each tab's last measured width by id. Returns null when any tab has never been measured
 * yet (a newly added tab), so old widths never apply to unmeasured tabs while removing an empty
 * tab keeps the surviving tabs' measured widths intact.
 */
export function widthsForTabs(byId: Readonly<Record<string, number>>, tabs: readonly { id: string }[]): number[] | null {
  const out: number[] = [];
  for (const tab of tabs) {
    const w = byId[tab.id];
    if (!Number.isFinite(w)) return null;
    out.push(w);
  }
  return out;
}

/** How many leading tabs fit, and where the current one goes (the videos site's fitItems) */
export function fitItems(widths: number[], gap: number, available: number, moreWidth: number, current: number): number[] {
  const n = widths.length;
  // Widths of other tabs (not measured yet) never decide: nothing fits until they are
  if (widths.some((w) => !Number.isFinite(w)) || current >= n) return [];
  const span = (ids: number[]) => ids.reduce((sum, i) => sum + widths[i], 0) + Math.max(0, ids.length - 1) * gap;
  const all = widths.map((_, i) => i);
  if (span(all) <= available + 0.5) return all;
  const room = available - moreWidth - gap;
  for (let k = n - 1; k >= 1; k--) {
    const lead = all.slice(0, k);
    const ids = current >= k ? [...lead.slice(0, k - 1), current] : lead;
    if (span(ids) <= room + 0.5) return ids;
  }
  return current >= 0 && widths[current] + gap + moreWidth <= available + 0.5 ? [current] : [];
}

/** A link in the More menu: it closes the menu, so the row follows the move itself (and shows the progress bar) */
function MenuLink({ start, href, own, ...props }: Omit<Parameters<typeof Link>[0], 'href'> & { href: string; own: readonly string[]; start: (move: () => void) => void }) {
  const router = useRouter();
  return (
    <Link
      {...props}
      href={href}
      onNavigate={(event) => {
        event.preventDefault();
        const to = onTopOfMove(href, own);
        noteMove(to);
        start(() => router.push(to));
      }}
    />
  );
}

export function PriorityTabs({ tabs, label, tabClassName, currentClassName, idleClassName, className = '', rowClassName = '', testId, tabTestIdPrefix, onSelect, currentButtons = false, moreExtra }: PriorityTabsProps) {
  const { t, locale, dir } = useLanguage();
  const navRef = useRef<HTMLElement>(null);
  const rowRef = useRef<HTMLUListElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLUListElement>(null);
  const menuId = useId();
  const [open, setOpen] = useState(false);
  /** A tab picked in the menu is on its way: the menu (and its link, with the link's own progress) is gone by then */
  const [moving, startMoving] = useTransition();
  const [widths, setWidths] = useState<{ byId: Record<string, number>; more: number; gap: number } | null>(null);
  const [fontVersion, setFontVersion] = useState(0);
  /** The nav's inner width (the observer updates it; it does not depend on which tab is current) */
  const [available, setAvailable] = useState<number | null>(null);
  const signature = tabs.map((tab) => `${tab.id}\u0000${tab.label}\u0000${tab.extraKey ?? ''}`).join('\u0001');
  const measureKey = `${locale}\u0002${signature}\u0002${fontVersion}`;
  const current = tabs.findIndex((tab) => tab.current);
  /** What these tabs decide in the address; a filter just chosen stays when one is pressed */
  const own = tabParams(tabs.flatMap((tab) => tab.href ?? []));
  const tabWidths = useMemo(() => (widths ? widthsForTabs(widths.byId, tabs) : null), [widths, tabs]);
  const allMeasured = tabWidths !== null;
  const restoreFocus = useRef(false);
  const remeasureQueued = useRef(false);

  // New labels, counts, locale, fonts, or removed empty tabs: measured again, but not under an open
  // menu while every surviving tab already has a measured width (its menu and focus stay intact
  // until it closes). Only a newly added unmeasured tab closes the menu and re-measures at once.
  const measured = useRef(measureKey);
  useLayoutEffect(() => {
    if (measured.current === measureKey) return;
    if (open && allMeasured) return;
    if (open) {
      restoreFocus.current = true;
      setOpen(false);
    }
    measured.current = measureKey;
    remeasureQueued.current = true;
    setWidths(null);
  }, [measureKey, open, allMeasured]);

  useLayoutEffect(() => {
    if (widths || !rowRef.current || !moreRef.current) return;
    const items = Array.from(rowRef.current.children) as HTMLElement[];
    if (items.length !== tabs.length) return;
    const gap = parseFloat(getComputedStyle(rowRef.current).columnGap) || 0;
    const byId: Record<string, number> = {};
    tabs.forEach((tab, i) => {
      byId[tab.id] = items[i].getBoundingClientRect().width;
    });
    remeasureQueued.current = false;
    setWidths({ byId, more: moreRef.current.getBoundingClientRect().width, gap });
    // Again whenever the widths are reset (new labels, locale, fonts in)
  }, [widths, tabs]);

  const measureAvailable = useCallback(() => {
    const nav = navRef.current;
    if (!nav) return;
    const style = getComputedStyle(nav);
    setAvailable(nav.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0));
  }, []);

  useLayoutEffect(measureAvailable, [measureAvailable, widths]);

  useEffect(() => {
    const nav = navRef.current;
    if (!nav || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => measureAvailable());
    observer.observe(nav);
    return () => observer.disconnect();
  }, [measureAvailable]);

  useEffect(() => {
    const fonts = document.fonts;
    if (!fonts) return;
    let live = true;
    const bump = () => {
      if (live) setFontVersion((v) => v + 1);
    };
    fonts.ready?.then(bump);
    fonts.addEventListener?.('loadingdone', bump);
    return () => {
      live = false;
      fonts.removeEventListener?.('loadingdone', bump);
    };
  }, [locale]);

  // The row is worked out on every render from the current tab, so a navigation (a transition)
  // always shows the new tab in the row; no state can hold an older choice
  const visible = useMemo(
    () => (widths && tabWidths && available !== null ? fitItems(tabWidths, widths.gap, available, widths.more, current) : null),
    [widths, tabWidths, available, current],
  );

  const measuring = visible === null;
  const shown = useMemo(() => (visible ? new Set(visible) : null), [visible]);
  const rowTabs = measuring ? tabs : tabs.filter((_, i) => shown!.has(i));
  const menuTabs = measuring ? [] : tabs.filter((_, i) => !shown!.has(i));
  const hasMenu = measuring || menuTabs.length > 0;
  const anyBusy = tabs.some((tab) => tab.busy);
  const menuBusy = menuTabs.some((tab) => tab.busy);

  // Everything fits again (a wider screen, fewer tabs): the menu has nothing to show, so close it before paint
  useLayoutEffect(() => {
    if (open && !measuring && menuTabs.length === 0) {
      restoreFocus.current = true;
      setOpen(false);
    }
  }, [open, measuring, menuTabs.length]);

  const close = useCallback((focusButton: boolean) => {
    if (focusButton) restoreFocus.current = true;
    setOpen(false);
  }, []);

  // After Escape or an auto-close (empty menu, newly added unmeasured tab), restore focus once any
  // deferred re-measurement finishes: to More if it is still rendered, else to the current/first tab.
  useLayoutEffect(() => {
    if (!restoreFocus.current || open || measuring || remeasureQueued.current) return;
    restoreFocus.current = false;
    const active = document.activeElement;
    if (active && active !== document.body && !navRef.current?.contains(active)) return;
    if (hasMenu && moreRef.current) {
      moreRef.current.focus({ preventScroll: true });
      return;
    }
    const currentIndex = rowTabs.findIndex((tab) => tab.current);
    const targetIndex = currentIndex >= 0 ? currentIndex : 0;
    const el = rowRef.current?.children[targetIndex]?.firstElementChild as HTMLElement | null | undefined;
    el?.focus({ preventScroll: true });
  }, [open, measuring, hasMenu, rowTabs]);

  // A tab picked from the menu gets the focus once it is current and in the row (after the state
  // change or the navigation), not More beside it
  const focusChosen = useRef<string | null>(null);
  // A pointer pick takes the focus without the keyboard ring (the active style shows the choice);
  // a keyboard pick (Enter/Space: a click with detail 0) shows the ring
  const pickedByPointer = useRef(false);
  useEffect(() => {
    const id = focusChosen.current;
    if (!id || measuring || tabs[current]?.id !== id) return;
    const index = rowTabs.findIndex((tab) => tab.id === id);
    const el = index >= 0 ? (rowRef.current?.children[index]?.firstElementChild as HTMLElement | null | undefined) : undefined;
    if (!el) return;
    focusChosen.current = null;
    if (pickedByPointer.current) focusQuietly(el);
    else el.focus({ preventScroll: true });
  });

  useEffect(() => {
    if (!open) return;
    const onDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (menuRef.current?.contains(target) || moreRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [open]);

  const menuIds = menuTabs.map((tab) => tab.id).join('\u0001');
  useLayoutEffect(() => {
    if (!open || !menuRef.current) return;
    fitToViewport(menuRef.current);
    if (!menuRef.current.contains(document.activeElement)) {
      const entries = Array.from(menuRef.current.querySelectorAll<HTMLElement>('[role="menuitem"]'));
      (entries.find((e) => e.getAttribute('aria-current')) ?? entries[0])?.focus();
    }
  }, [open, menuIds, dir]);

  const onMenuKey = (event: KeyboardEvent<HTMLUListElement>) => {
    const entries = Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
    const at = entries.indexOf(document.activeElement as HTMLElement);
    const go = (i: number) => entries[(i + entries.length) % entries.length]?.focus();
    if (event.key === 'ArrowDown') { event.preventDefault(); go(at + 1); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); go(at - 1); }
    else if (event.key === 'Home') { event.preventDefault(); go(0); }
    else if (event.key === 'End') { event.preventDefault(); go(entries.length - 1); }
    else if (event.key === 'Escape') { event.preventDefault(); close(true); }
    else if (event.key === 'Tab') setOpen(false);
    else if (event.key === ' ') { event.preventDefault(); (document.activeElement as HTMLElement | null)?.click(); }
  };

  const onMoreKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setOpen(true);
    }
  };

  return (
    <nav ref={navRef} aria-label={label} aria-busy={anyBusy || undefined} className={`relative flex min-w-0 items-center ${className}`} data-testid={testId} data-measuring={measuring || undefined}>
      <ul ref={rowRef} className={`flex min-w-0 flex-nowrap [&>*]:shrink-0 ${measuring ? MEASURING_ROW : ''} ${rowClassName}`}>
        {rowTabs.map((tab) => (
          <li key={tab.id}>
            {tab.href ? (
              <ListLink own={own} href={tab.href} aria-current={tab.current ? 'page' : undefined} className={`${tabClassName} ${tab.current ? currentClassName : idleClassName}`} data-testid={tabTestIdPrefix ? `${tabTestIdPrefix}${tab.id}` : undefined}>
                {tab.label}
                {tab.extra}
              </ListLink>
            ) : (
              <button type="button" {...(currentButtons ? { 'aria-current': tab.current ? ('page' as const) : undefined } : { 'aria-pressed': tab.current })} onClick={() => onSelect?.(tab.id)} className={`${tabClassName} ${tab.current ? currentClassName : idleClassName}`} data-testid={tabTestIdPrefix ? `${tabTestIdPrefix}${tab.id}` : undefined}>
                {tab.label}
                {tab.extra}
              </button>
            )}
          </li>
        ))}
      </ul>
      {moving && <NavProgress />}
      {hasMenu && (
        <div className={measuring ? 'invisible absolute' : 'relative shrink-0'} style={widths?.gap ? { marginInlineStart: widths.gap } : undefined}>
          <button
            ref={moreRef}
            type="button"
            aria-haspopup="menu"
            aria-expanded={open}
            aria-controls={open ? menuId : undefined}
            aria-busy={menuBusy || undefined}
            tabIndex={measuring ? -1 : undefined}
            onClick={() => {
              // A pick that never became current is forgotten on the next open
              focusChosen.current = null;
              setOpen((o) => !o);
            }}
            onKeyDown={onMoreKey}
            className={`inline-flex items-center gap-1 whitespace-nowrap ${tabClassName} ${idleClassName}`}
            data-testid={testId ? `${testId}-more` : undefined}
          >
            {t('common.moreTabs')}
            {/* Measured with every tab's mark (the widest it can be), shown with the menu's own */}
            {moreExtra?.((measuring ? tabs : menuTabs).map((tab) => tab.id))}
            <svg data-help-exempt="inside the labelled More button" aria-hidden="true" viewBox="0 0 24 24" className={`h-4 w-4 transition-transform ${open ? 'rotate-180' : ''}`} fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"><path d="m6 9 6 6 6-6" /></svg>
          </button>
          {open && menuTabs.length > 0 && (
            <ul ref={menuRef} id={menuId} role="menu" aria-label={t('common.moreTabsMenu')} onKeyDown={onMenuKey} className="aun-menu" style={{ position: 'absolute', insetInlineStart: 'auto', insetInlineEnd: 0, insetBlockStart: 'calc(100% + 4px)', width: 'max-content', minWidth: '12rem', maxWidth: 'calc(100vw - 16px)', paddingTop: 4 }} data-testid={testId ? `${testId}-menu` : undefined}>
              {menuTabs.map((tab) => (
                <li key={tab.id} role="none">
                  {tab.href ? (
                    <MenuLink
                      start={startMoving}
                      own={own}
                      href={tab.href}
                      role="menuitem"
                      tabIndex={-1}
                      aria-current={tab.current ? 'page' : undefined}
                      onClick={(event) => {
                        focusChosen.current = tab.id;
                        pickedByPointer.current = event.detail > 0;
                        close(false);
                      }}
                      className={`aun-menu-item ${MENU_PILL} ${tab.current ? 'font-semibold' : ''}`}
                      data-testid={testId ? `${testId}-menu-${tab.id}` : undefined}
                    >
                      {tab.label}
                      {tab.extra}
                    </MenuLink>
                  ) : (
                    <button
                      type="button"
                      role="menuitem"
                      tabIndex={-1}
                      {...(currentButtons && tab.current ? { 'aria-current': 'page' as const } : {})}
                      onClick={(event) => {
                        // The chosen tab takes a slot in the row and the focus
                        focusChosen.current = tab.id;
                        pickedByPointer.current = event.detail > 0;
                        close(false);
                        onSelect?.(tab.id);
                      }}
                      className={`aun-menu-item ${MENU_PILL} w-full text-start ${tab.current ? 'font-semibold' : ''}`}
                      data-testid={testId ? `${testId}-menu-${tab.id}` : undefined}
                    >
                      {tab.label}
                      {tab.extra}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </nav>
  );
}
