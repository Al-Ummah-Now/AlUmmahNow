import { moreChannels } from '@al-ummah/shared-types';
import { creditNames } from '../credit';

describe('the credit line', () => {
  it.each([[1, 'and 1 more', 'وقناة أخرى'], [2, 'and 2 more', 'وقناتان أخريان'], [3, 'and 3 more', 'و٣ قنوات أخرى'], [10, 'and 10 more', 'و١٠ قنوات أخرى'], [11, 'and 11 more', 'و١١ قناة أخرى']])('says how many follow the owner: %i', (others, en, ar) => {
    expect(moreChannels(others, 'en')).toBe(en);
    expect(moreChannels(others, 'ar')).toBe(ar);
  });

  const video = (...names: string[]) => ({ channelName: names[0], collaborators: names.slice(1).map((name) => ({ id: name, name, isVerified: false })) });
  it('names one channel, both of two, and the first of more', () => {
    expect(creditNames(video('A'), 'en')).toBe('A');
    expect(creditNames(video('A', 'B'), 'en')).toBe('A and B');
    expect(creditNames(video('A', 'B', 'C'), 'en')).toBe('A and 2 more');
    expect(creditNames(video('قناة نور', 'السيرة'), 'ar')).toBe('قناة نور والسيرة');
    expect(creditNames(video('قناة نور', 'Seerah Weekly'), 'ar')).toBe('قناة نور و Seerah Weekly');
  });

  it('is empty without a video or a channel name, and takes the names of the page’s language', () => {
    expect(creditNames(null, 'en')).toBe('');
    expect(creditNames({}, 'en')).toBe('');
    expect(creditNames({ channelName: 'Noor', channelNameLocalized: { ar: 'نور' }, collaborators: [{ id: 'b', name: 'Seerah', nameLocalized: { ar: 'السيرة' }, isVerified: false }] }, 'ar')).toBe('نور والسيرة');
  });
});
