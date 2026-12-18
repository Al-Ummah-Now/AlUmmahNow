import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { showGestureHintOnce, GESTURE_HINT_KEY, GESTURE_HINT_MS } from '../gesture-hint';

const hintIn = (el: HTMLElement) => el.querySelector('.vjs-gesture-hint');

beforeEach(() => localStorage.clear());
afterEach(() => jest.useRealTimers());

describe('showGestureHintOnce', () => {
  it('shows a localized hint the first time only', () => {
    const first = document.createElement('div');
    showGestureHintOnce(first, 'ar');
    expect(hintIn(first)?.textContent).toContain('انقر مرتين');
    expect(hintIn(first)?.getAttribute('dir')).toBe('rtl');
    expect(localStorage.getItem(GESTURE_HINT_KEY)).toBe('1');

    const second = document.createElement('div');
    showGestureHintOnce(second, 'ar');
    expect(hintIn(second)).toBeNull();
  });

  it('removes itself after the timeout', () => {
    jest.useFakeTimers();
    const el = document.createElement('div');
    showGestureHintOnce(el, 'en');
    jest.advanceTimersByTime(GESTURE_HINT_MS);
    expect(hintIn(el)).toBeNull();
  });

  it('can be dismissed with a named button', () => {
    const el = document.createElement('div');
    showGestureHintOnce(el, 'en');
    const close = el.querySelector('button') as HTMLButtonElement;
    expect(close.getAttribute('aria-label')).toBe('Dismiss');
    close.click();
    expect(hintIn(el)).toBeNull();
  });

  it('uses the player theme tokens instead of hard-coded colours (#1663)', () => {
    const css = readFileSync(join(process.cwd(), 'src/styles/video-player.css'), 'utf8');
    const block = css.match(/\.vjs-gesture-hint\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(block).toContain('background: var(--fanous-player-menu)');
    expect(block).toContain('color: var(--fanous-player-icon)');
    expect(block).toContain('box-shadow: var(--fanous-player-menu-edge)');
    expect(block).not.toMatch(/rgba\(|#[0-9a-f]{3,8}/i);
  });
});
