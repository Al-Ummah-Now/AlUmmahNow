/** Studio's caption preview has the player's vowel marks option, for Arabic files only. */
import { fireEvent, render, screen } from '@testing-library/react';
import SubtitlePreview from '../SubtitlePreview';

jest.mock('@/hooks/useLanguage', () => ({ useLanguage: () => ({ t: {}, lang: 'en' }) }));

const cues = [{ startTime: '00:00:00.000', endTime: '00:00:01.000', text: 'قال تعالى: ﴿قُلْ هُوَ ٱللَّهُ أَحَدٌ﴾ (الإخلاص ١)' }];
const marked = (root: HTMLElement) => [...root.querySelectorAll('[data-vowel-marks]')].map((el) => el.textContent);

beforeEach(() => localStorage.clear());

test('draws speech with the font, never Quran text, and remembers the choice', () => {
  localStorage.setItem('vjs-text-track-settings', JSON.stringify({ color: '#FF0', fontFamily: 'casual' }));
  const { container, unmount } = render(<SubtitlePreview cues={cues} language="ar" />);
  expect(marked(container)).toEqual([]);
  const option = screen.getByRole('switch', { name: 'With vowel marks (tashkeel)' });
  expect(option).toHaveAccessibleDescription(/can have mistakes/);
  expect(option).not.toBeChecked();
  fireEvent.click(option);
  expect(option).toBeChecked();
  expect(marked(container)).toEqual(['قال تعالى:']);
  expect(JSON.parse(localStorage.getItem('vjs-text-track-settings')!)).toEqual({ color: '#FF0', fontFamily: 'casual' });
  unmount();
  expect(marked(render(<SubtitlePreview cues={cues} language="ar" />).container)).toEqual(['قال تعالى:']);
});

test("the player's earlier font with vowel marks is read, and can be turned off", () => {
  localStorage.setItem('vjs-text-track-settings', JSON.stringify({ fontFamily: 'vowel-marks' }));
  const { container, unmount } = render(<SubtitlePreview cues={cues} language="ar" />);
  expect(marked(container)).toEqual(['قال تعالى:']);
  fireEvent.click(screen.getByRole('switch'));
  unmount();
  expect(marked(render(<SubtitlePreview cues={cues} language="ar" />).container)).toEqual([]);
});

test('no option for other languages', () => {
  render(<SubtitlePreview cues={[{ startTime: '00:00:00.000', endTime: '00:00:01.000', text: 'Hello' }]} language="en" />);
  expect(screen.queryByRole('switch')).toBeNull();
});
