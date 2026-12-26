/** Where a quote was said: the word times of the speech model, and what is known to be off about them. */
import { locateQuote, wordsOf } from '../review/words';

const segment = (text: string, times: Array<[number, number]>) => ({ startMs: times[0]![0], endMs: times[times.length - 1]![1], text, words: text.split(' ').map((word, i) => ({ text: word, startMs: times[i]![0], endMs: times[i]![1] })) });

describe('the time of a quote', () => {
  it('the first word of a sentence does not start in the pause before it', async () => {
    const words = wordsOf(segment('The farmer left. "Our neighbour stayed', [[1000, 3000], [3000, 3500], [3500, 4000], [4000, 6500], [6500, 7000], [7000, 7400]]));
    expect(words.map((w) => w.startMs)).toEqual([2200, 3000, 3500, 5700, 6500, 7000]);
    expect(await locateQuote('our neighbour stayed', words)).toMatchObject({ startMs: 5700, endMs: 7400, approx: false });
  });
  it('the same after an Arabic question mark; any other word keeps its time, however long it is', () => {
    expect(wordsOf(segment('كيف الحال؟ بخير والحمد لله', [[0, 700], [700, 3000], [3000, 5000], [5000, 7000], [7000, 7300]])).map((w) => w.startMs)).toEqual([0, 700, 4200, 5000, 7000]);
  });
  it('times spread over a segment are left alone: they are near anyway', () => {
    expect(wordsOf({ startMs: 0, endMs: 6000, text: 'one two' })).toMatchObject([{ startMs: 0, approx: true }, { startMs: 3000, approx: true }]);
  });
});
