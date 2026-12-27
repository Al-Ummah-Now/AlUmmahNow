/** Studio's caption preview offers the player's font with vowel marks, for Arabic files only. */
import { fireEvent, render, screen } from '@testing-library/react';
import SubtitlePreview from '../SubtitlePreview';

jest.mock('@/hooks/useLanguage', () => ({ useLanguage: () => ({ t: {}, lang: 'en' }) }));

const cues = [{ startTime: '00:00:00.000', endTime: '00:00:01.000', text: 'قال تعالى: ﴿قُلْ هُوَ ٱللَّهُ أَحَدٌ﴾ (الإخلاص ١)' }];
const marked = (root: HTMLElement) => [...root.querySelectorAll('[data-vowel-marks]')].map((el) => el.textContent);

beforeEach(() => localStorage.clear());

test('draws speech with the font, never Quran text, and remembers the choice', () => {
  localStorage.setItem('vjs-text-track-settings', JSON.stringify({ color: '#FF0' }));
  const { container, unmount } = render(<SubtitlePreview cues={cues} language="ar" />);
  expect(marked(container)).toEqual([]);
  fireEvent.change(screen.getByLabelText('Font'), { target: { value: 'vowel-marks' } });
  expect(marked(container)).toEqual(['قال تعالى:']);
  expect(screen.getByText(/can have mistakes/)).toBeTruthy();
  expect(JSON.parse(localStorage.getItem('vjs-text-track-settings')!)).toEqual({ color: '#FF0', fontFamily: 'vowel-marks' });
  unmount();
  expect(marked(render(<SubtitlePreview cues={cues} language="ar" />).container)).toEqual(['قال تعالى:']);
});

test('no choice for other languages', () => {
  render(<SubtitlePreview cues={[{ startTime: '00:00:00.000', endTime: '00:00:01.000', text: 'Hello' }]} language="en" />);
  expect(screen.queryByTestId('subtitle-preview-font')).toBeNull();
});
