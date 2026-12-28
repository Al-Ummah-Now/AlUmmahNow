import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { showGestureHintOnce, GESTURE_HINT_KEY, GESTURE_HINT_MS, GESTURE_HINT_READ_MS } from '../gesture-hint';

const hintIn = (el: HTMLElement) => el.querySelector('.vjs-gesture-hint');

beforeEach(() => localStorage.clear());
afterEach(() => jest.useRealTimers());

/** A caption (or the note) where jsdom, which lays nothing out, would have none */
const place = (el: Element, top: number, bottom: number) => {
  el.getBoundingClientRect = () => ({ left: 0, right: 200, width: 200, top, bottom, height: bottom - top }) as DOMRect;
};
function playerWithCaption() {
  const parent = document.body.appendChild(document.createElement('div'));
  parent.innerHTML = '<div class="video-js"><div class="vjs-text-track-display"><div><div class="vjs-text-track-cue"><div>Words</div></div></div></div></div>';
  const caption = parent.querySelector('.vjs-text-track-cue > div')!;
  return { parent, player: parent.firstElementChild as HTMLElement, caption };
}

describe('showGestureHintOnce', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    document.body.replaceChildren();
  });

  it('shows a localized hint the first time only', () => {
    const first = document.createElement('div');
    showGestureHintOnce(first, 'ar');
    expect(hintIn(first)?.textContent).toContain('انقر مرتين');
    expect(hintIn(first)?.getAttribute('dir')).toBe('rtl');
    jest.advanceTimersByTime(GESTURE_HINT_MS + 500);
    expect(hintIn(first)).toBeNull();
    expect(localStorage.getItem(GESTURE_HINT_KEY)).toBe('1');

    const second = document.createElement('div');
    showGestureHintOnce(second, 'ar');
    jest.advanceTimersByTime(1000);
    expect(hintIn(second)).toBeNull();
  });

  it('waits while it would cover the big Play button, and comes up once Play is gone', () => {
    const el = document.body.appendChild(document.createElement('div'));
    const play = el.appendChild(document.createElement('button'));
    play.className = 'vjs-big-play-button';
    place(play, 0, 60);
    showGestureHintOnce(el, 'en');
    jest.advanceTimersByTime(GESTURE_HINT_MS * 2);
    expect(hintIn(el)).toBeNull();
    expect(localStorage.getItem(GESTURE_HINT_KEY)).toBeNull();
    play.getBoundingClientRect = () => ({ left: 0, right: 0, width: 0, top: 0, bottom: 0, height: 0 }) as DOMRect;
    jest.advanceTimersByTime(300);
    expect(hintIn(el)).not.toBeNull();
  });

  it('gives way to the progress bar label under the pointer, and comes back when it goes', () => {
    const el = document.body.appendChild(document.createElement('div'));
    showGestureHintOnce(el, 'en');
    expect(hintIn(el)).not.toBeNull();
    // ProgressTooltip draws it in the player layer, outside the player
    const label = document.body.appendChild(document.createElement('div'));
    label.className = 'vjs-fanous-layer vjs-fanous-tip';
    place(label, -10, 10);
    jest.advanceTimersByTime(50);
    expect(hintIn(el)).toBeNull();
    label.remove();
    jest.advanceTimersByTime(300);
    expect(hintIn(el)).not.toBeNull();
  });

  it('takes larger text down until it is above the controls, never below its normal size', () => {
    const el = document.body.appendChild(document.createElement('div'));
    const bar = el.appendChild(document.createElement('div'));
    bar.className = 'vjs-progress-holder';
    place(bar, 100, 140);
    // 4px of height for each 1px of text
    const size = (hint: HTMLElement) => parseFloat(hint.style.fontSize || '28');
    const style = jest.spyOn(window, 'getComputedStyle').mockReturnValue({ fontSize: '28px', opacity: '1' } as CSSStyleDeclaration);
    const rect = jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return { left: 0, right: 300, width: 300, top: 0, bottom: size(this) * 4, height: size(this) * 4 } as DOMRect;
    });
    showGestureHintOnce(el, 'en');
    expect((hintIn(el) as HTMLElement).style.fontSize).toBe('23px');
    // No room even at the normal size: it is not there
    place(bar, 50, 90);
    jest.advanceTimersByTime(300);
    expect(hintIn(el)).toBeNull();
    rect.mockRestore();
    style.mockRestore();
  });

  it('can be dismissed with a named button', () => {
    const el = document.createElement('div');
    showGestureHintOnce(el, 'en');
    const close = el.querySelector('button') as HTMLButtonElement;
    expect(close.getAttribute('aria-label')).toBe('Dismiss');
    close.click();
    expect(hintIn(el)).toBeNull();
    expect(localStorage.getItem(GESTURE_HINT_KEY)).toBe('1');
  });

  it('never comes up over a caption, and shows once there is room', () => {
    const { player, caption } = playerWithCaption();
    place(caption, -10, 10);
    showGestureHintOnce(player, 'en');
    expect(hintIn(player)).toBeNull();
    place(caption, 100, 120);
    jest.advanceTimersByTime(300);
    expect(hintIn(player)).not.toBeNull();
  });

  it('leaves at once when a caption reaches it, and counts as seen only when it could be read', () => {
    const { player, caption } = playerWithCaption();
    place(caption, 100, 120);
    showGestureHintOnce(player, 'en');
    jest.advanceTimersByTime(1000);
    place(caption, -10, 10);
    jest.advanceTimersByTime(20);
    expect(hintIn(player)).toBeNull();
    expect(localStorage.getItem(GESTURE_HINT_KEY)).toBeNull();

    // Its second and last try on this video
    place(caption, 100, 120);
    jest.advanceTimersByTime(300);
    expect(hintIn(player)).not.toBeNull();
    jest.advanceTimersByTime(GESTURE_HINT_READ_MS);
    place(caption, -10, 10);
    jest.advanceTimersByTime(20);
    expect(hintIn(player)).toBeNull();
    expect(localStorage.getItem(GESTURE_HINT_KEY)).toBe('1');
  });

  it('waits for the chapter note to go', () => {
    const { parent, player, caption } = playerWithCaption();
    place(caption, 100, 120);
    const note = parent.appendChild(document.createElement('div'));
    note.className = 'vjs-fanous-chapter-toast';
    showGestureHintOnce(player, 'en');
    expect(hintIn(player)).toBeNull();
    note.style.opacity = '0';
    jest.advanceTimersByTime(300);
    expect(hintIn(player)).not.toBeNull();
  });

  it('stops with the player, without counting as seen', () => {
    const el = document.createElement('div');
    showGestureHintOnce(el, 'en')();
    expect(hintIn(el)).toBeNull();
    jest.advanceTimersByTime(GESTURE_HINT_MS);
    expect(hintIn(el)).toBeNull();
    expect(localStorage.getItem(GESTURE_HINT_KEY)).toBeNull();
  });

  it('uses the player theme tokens instead of hard-coded colours (#1663)', () => {
    const css = readFileSync(join(process.cwd(), 'src/styles/video-player.css'), 'utf8');
    const block = css.match(/\.vjs-gesture-hint\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(block).toContain('background: var(--fanous-player-menu)');
    expect(block).toContain('color: var(--fanous-player-icon)');
    // An edge, not a menu's shadow: that dimmed the captions under it
    expect(block).toContain('border: 1px solid var(--fanous-player-pill-edge)');
    expect(block).not.toContain('box-shadow');
    expect(block).not.toMatch(/rgba\(|#[0-9a-f]{3,8}/i);
  });
});
