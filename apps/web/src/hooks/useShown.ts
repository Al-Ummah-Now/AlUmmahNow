'use client';

import { useEffect, useRef, type RefObject } from 'react';
import { AD_SHOWN_MS, AD_SHOWN_RATIO } from '@al-ummah/shared-types';
import { currentFullscreenElement, FULLSCREEN_EVENTS } from '@/lib/video/player-layer';

/** An iPhone plays a video in a fullscreen of its own, which the page's fullscreen element says nothing about */
const IPHONE_EVENTS = ['webkitbeginfullscreen', 'webkitendfullscreen'] as const;
type IPhoneVideo = HTMLVideoElement & { webkitDisplayingFullscreen?: boolean };

/** The places of the card that are looked at: the middle of each field, so half a card is half of them */
const ROWS = 6;
const COLUMNS = 3;

/** Is half of the element really seen? Not under a dialog, a menu or a player, nor while something else fills the screen. */
function isSeen(element: Element): boolean {
  const fullscreen = currentFullscreenElement();
  if (fullscreen && !fullscreen.contains(element)) return false;
  if ([...document.querySelectorAll<IPhoneVideo>('video')].some((video) => video.webkitDisplayingFullscreen)) return false;
  const { left, top, width, height } = element.getBoundingClientRect();
  let seen = 0;
  for (let row = 0; row < ROWS; row++) {
    for (let column = 0; column < COLUMNS; column++) {
      if (element.contains(document.elementFromPoint(left + (width * (column + 0.5)) / COLUMNS, top + (height * (row + 0.5)) / ROWS))) seen++;
    }
  }
  return seen >= ROWS * COLUMNS * AD_SHOWN_RATIO;
}

/** Calls `onShown` once half of the element was seen for one second without a break, in a tab that is in front. */
export function useShown(target: RefObject<Element | null>, onShown: () => void): void {
  const latest = useRef(onShown);
  useEffect(() => {
    latest.current = onShown;
  });
  useEffect(() => {
    const element = target.current;
    if (!element || typeof IntersectionObserver !== 'function') return undefined;
    let inView = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    /** Starts the second again. Nothing says when a cover goes, so a covered card is looked at again after each second */
    const check = () => {
      clearTimeout(timer);
      if (!inView || document.visibilityState !== 'visible') return;
      const seen = isSeen(element);
      timer = setTimeout(() => (seen && isSeen(element) ? done() : check()), AD_SHOWN_MS);
    };
    const observer = new IntersectionObserver((entries) => {
      const now = entries[entries.length - 1]!;
      inView = now.isIntersecting && now.intersectionRatio >= AD_SHOWN_RATIO;
      check();
    }, { threshold: AD_SHOWN_RATIO });
    const changes = ['visibilitychange', ...FULLSCREEN_EVENTS, ...IPHONE_EVENTS];
    const stop = () => {
      clearTimeout(timer);
      observer.disconnect();
      // Caught on the way down: the iPhone's events stay on their video
      for (const name of changes) document.removeEventListener(name, check, true);
    };
    function done() {
      stop();
      latest.current();
    }
    observer.observe(element);
    for (const name of changes) document.addEventListener(name, check, true);
    return stop;
  }, [target]);
}
