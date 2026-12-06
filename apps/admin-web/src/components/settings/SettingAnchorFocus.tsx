'use client';

/**
 * Scrolls to, focuses, and briefly highlights a targeted setting section driven by
 * `?focus=<anchor>` or `#<anchor>`. Mounted once inside AdminShell so every protected
 * admin page — including sibling-owned pages (/captions-settings, /costs) — gets
 * redirect-safe anchor focus and highlight automatically.
 */
import { useEffect } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import { readFocusAnchor } from './anchor';

export const SETTING_HIGHLIGHT_ATTR = 'data-setting-highlight';
export const SETTING_HIGHLIGHT_CLASS = 'setting-anchor-highlight';
export const SETTING_HIGHLIGHT_MS = 2800;

let activeElement: HTMLElement | null = null;
let activeTimer: ReturnType<typeof setTimeout> | null = null;

function clearHighlight() {
  if (activeTimer !== null) {
    clearTimeout(activeTimer);
    activeTimer = null;
  }
  if (activeElement) {
    activeElement.removeAttribute(SETTING_HIGHLIGHT_ATTR);
    activeElement.classList.remove(SETTING_HIGHLIGHT_CLASS);
    activeElement = null;
  }
}

/**
 * Scroll to `anchor`, move keyboard focus to it without jumping again, and briefly
 * highlight the section. Returns true if the element was found in the document.
 */
export function focusSettingAnchor(anchor: string): boolean {
  if (typeof document === 'undefined' || !anchor) return false;
  const el = document.getElementById(anchor);
  if (!el) return false;

  clearHighlight();

  const reducedMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  if (typeof el.scrollIntoView === 'function') {
    el.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'center' });
  }

  if (!el.hasAttribute('tabindex')) {
    el.setAttribute('tabindex', '-1');
  }
  if (typeof el.focus === 'function') {
    el.focus({ preventScroll: true });
  }

  // Force reflow so re-clicking the same anchor cleanly restarts the transition
  void el.offsetWidth;
  el.setAttribute(SETTING_HIGHLIGHT_ATTR, 'true');
  el.classList.add(SETTING_HIGHLIGHT_CLASS);
  activeElement = el;

  activeTimer = setTimeout(() => {
    if (activeElement === el) {
      el.removeAttribute(SETTING_HIGHLIGHT_ATTR);
      el.classList.remove(SETTING_HIGHLIGHT_CLASS);
      activeElement = null;
      activeTimer = null;
    }
  }, SETTING_HIGHLIGHT_MS);

  return true;
}

export function SettingAnchorFocus() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const searchString = searchParams.toString();

  useEffect(() => {
    let cancelled = false;
    let rafId = 0;

    const trigger = () => {
      if (cancelled) return;
      const anchor = readFocusAnchor(window.location.search, window.location.hash);
      if (!anchor) return;
      let attempts = 0;
      const tryFocus = () => {
        if (cancelled) return;
        if (focusSettingAnchor(anchor)) return;
        attempts += 1;
        if (attempts < 20) {
          rafId = window.requestAnimationFrame(tryFocus);
        }
      };
      rafId = window.requestAnimationFrame(tryFocus);
    };

    trigger();
    window.addEventListener('hashchange', trigger);
    return () => {
      cancelled = true;
      window.removeEventListener('hashchange', trigger);
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [pathname, searchString]);

  return null;
}
