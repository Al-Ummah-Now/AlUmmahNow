/**
 * The height a player may take so that it shows whole, controls included, without scrolling: the screen less the
 * sticky header, what the page puts above the player, and the tab bar on phones. One rule for every page
 * (components/VideoPlayer/FitFrame.tsx).
 */
import { stickyTopInset } from './theatre-scroll';

/** Space kept under the player, and above it on a page where it is reached by scrolling */
export const PLAYER_GAP = 16;

/** What the screen has besides room for a player, in px. */
export function takenByPage(frame: HTMLElement, win: Window = window): number {
  const header = stickyTopInset(win.document);
  const tabs = win.document.querySelector('.tabbar')?.getBoundingClientRect().height ?? 0;
  const screen = win.innerHeight - header - tabs;
  const above = Math.max(0, frame.getBoundingClientRect().top + win.scrollY - header);
  // Lower down the page the player is scrolled to: it then has the screen to itself
  return Math.ceil(header + tabs + PLAYER_GAP + (above > screen / 2 ? PLAYER_GAP : above));
}
