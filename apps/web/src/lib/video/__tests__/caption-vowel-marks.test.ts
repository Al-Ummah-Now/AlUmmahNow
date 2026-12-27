/** @jest-environment node */
/** Quran text never reaches the font that adds vowel marks (lib/video/caption-vowel-marks.ts). */
import { quranCueText } from '@al-ummah/shared-types';
import { isArabicCaption, vowelMarkRuns } from '../caption-vowel-marks';
import vectors from './caption-vowel-marks.vectors.json';

const draw = (text: string, runs: { start: number; end: number }[]) =>
  [...runs].reverse().reduce((out, r) => `${out.slice(0, r.start)}⟦${out.slice(r.start, r.end)}⟧${out.slice(r.end)}`, text);

describe('vowelMarkRuns', () => {
  test.each(vectors.tracks.map((track) => [track.name, track.cues] as const))('%s', (_name, cues: { marked: string; credited?: boolean }[]) => {
    const texts = cues.map((cue) => ({ text: cue.marked.replace(/[⟦⟧]/g, ''), credited: cue.credited }));
    expect(vowelMarkRuns(texts).map((runs, i) => draw(texts[i]!.text, runs))).toEqual(cues.map((cue) => cue.marked));
  });

  test('cue tags and character references are not words', () => {
    expect(draw('<v محمد>أهلا <i>بكم</i> &amp; شكرا', vowelMarkRuns([{ text: '<v محمد>أهلا <i>بكم</i> &amp; شكرا' }])[0]!)).toBe('<v محمد>⟦أهلا⟧ <i>⟦بكم⟧</i> &amp; ⟦شكرا⟧');
  });
});

test('a verse as the API serves it stays out of the font, with its reference', () => {
  const verse = quranCueText('قُلْ هُوَ ٱللَّهُ أَحَدٌ', 'الإخلاص', '112:1', 'ar');
  const text = `قال تعالى: ${verse} صدق الله العظيم`;
  expect(draw(text, vowelMarkRuns([{ text, credited: true }])[0]!)).toBe(`⟦قال تعالى:⟧ ${verse} ⟦صدق الله العظيم⟧`);
});

test('Arabic tracks only', () => {
  expect(['ar', 'ar-EG', 'AR'].map(isArabicCaption)).toEqual([true, true, true]);
  expect(['en', 'fa', 'ur', 'arc', '', undefined].map(isArabicCaption)).toEqual([false, false, false, false, false, false]);
});
