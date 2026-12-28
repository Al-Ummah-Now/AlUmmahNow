/**
 * The current-chapter note never covers a caption: it leaves at once when one reaches it, stays away
 * for that chapter, and starts afresh with the next (lib/video/chapter-note.ts). jsdom has no layout,
 * so the boxes are given; e2e/player/chapter-note-cases.ts checks the real ones.
 */
import React from 'react';
import { act, render, screen } from '@testing-library/react';
import type { VideoChapter } from '@al-ummah/shared-types';
import { CurrentChapter } from '../CurrentChapter';

jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ t: jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS, lang: 'en', locale: 'en', dir: 'ltr', isRTL: false }),
}));

const c1 = { id: 'c1', title: 'Opening', startTime: 0, endTime: 30 } as VideoChapter;
const c2 = { id: 'c2', title: 'The middle', startTime: 30, endTime: 60 } as VideoChapter;
const NOTE = new DOMRect(150, 8, 180, 44);
const CLEAR = new DOMRect(60, 100, 220, 40);
const UNDER_NOTE = new DOMRect(60, 40, 220, 100);
let caption: DOMRect | null;

const Player = ({ chapter }: { chapter: VideoChapter | null }) => (
  <div>
    <div className="vjs-text-track-display"><div className="vjs-text-track-cue"><div data-testid="caption">Words</div></div></div>
    <CurrentChapter chapter={chapter} />
  </div>
);
const note = () => screen.getByRole('status');
const frames = (ms = 50) => act(() => { jest.advanceTimersByTime(ms); });

beforeEach(() => {
  jest.useFakeTimers();
  caption = null;
  jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.dataset.testid === 'caption') return caption ?? new DOMRect();
    return this.getAttribute('role') === 'status' ? NOTE : new DOMRect();
  });
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it('shows beside captions that leave it room', () => {
  caption = CLEAR;
  render(<Player chapter={c1} />);
  frames(1000);
  expect(note()).toHaveClass('opacity-100');
});

it('does not come up over a caption that is already there', () => {
  caption = UNDER_NOTE;
  render(<Player chapter={c1} />);
  expect(note()).toHaveClass('opacity-0');
});

it('leaves at once, with no fade, when a caption reaches it, and does not come back for that chapter', () => {
  caption = CLEAR;
  render(<Player chapter={c1} />);
  frames();
  caption = UNDER_NOTE;
  frames();
  expect(note()).toHaveClass('opacity-0');
  expect(note()).not.toHaveClass('transition-opacity');
  caption = CLEAR;
  frames();
  expect(note()).toHaveClass('opacity-0');
});

it('still gives way in the next chapter when the note never left the screen in between', () => {
  const { rerender } = render(<Player chapter={c1} />);
  frames();
  expect(note()).toHaveClass('opacity-100');
  caption = UNDER_NOTE;
  rerender(<Player chapter={c2} />);
  frames();
  expect(note()).toHaveClass('opacity-0');
});

it('comes up again in the next chapter, and in the same one the next time round', () => {
  caption = UNDER_NOTE;
  const { rerender } = render(<Player chapter={c1} />);
  expect(note()).toHaveClass('opacity-0');
  caption = null;
  rerender(<Player chapter={c2} />);
  expect(note()).toHaveClass('opacity-100');
  rerender(<Player chapter={c1} />);
  expect(note()).toHaveClass('opacity-100');
});
