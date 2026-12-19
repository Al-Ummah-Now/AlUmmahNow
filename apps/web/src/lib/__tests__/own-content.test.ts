import { isOwnContent } from '../own-content';

const salma = { id: 'u-salma', channels: [{ id: 'ch-noor' }, { id: 'ch-huda' }] };

describe('isOwnContent', () => {
  it('written by the account, as itself or as any channel', () => {
    expect(isOwnContent(salma, { userId: 'u-salma' })).toBe(true);
    expect(isOwnContent(salma, { userId: 'u-salma', channelId: 'ch-elsewhere' })).toBe(true);
  });

  it('written by another manager as a channel the account manages', () => {
    expect(isOwnContent(salma, { userId: 'u-yusuf', channelId: 'ch-noor' })).toBe(true);
  });

  it("someone else's", () => {
    expect(isOwnContent(salma, { userId: 'u-yusuf' })).toBe(false);
    expect(isOwnContent(salma, { userId: 'u-yusuf', channelId: 'ch-elsewhere' })).toBe(false);
  });

  it('signed out: nothing is own', () => {
    expect(isOwnContent(null, { userId: 'u-salma', channelId: 'ch-noor' })).toBe(false);
    expect(isOwnContent({ id: null, channels: salma.channels }, { userId: 'u-yusuf', channelId: 'ch-noor' })).toBe(false);
  });
});
