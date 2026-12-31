import { parseShorts } from '../shorts';

const item = { id: 's1', title: 'One hadith', titleLocalized: { ar: 'حديث' }, views: 7, poster: 'https://img.example.test/s1.jpg', channelId: 'c1', channelName: 'Noor', channelNameLocalized: { ar: 'نور' }, width: 1080, height: 1920, durationSeconds: 40 };

describe('parseShorts', () => {
  it('reads what a card shows', () => {
    expect(parseShorts({ items: [item], next: 's1' })).toEqual({
      data: [expect.objectContaining({ id: 's1', title: 'One hadith', titleLocalized: { ar: 'حديث' }, views: 7, thumbnailUrl: 'https://img.example.test/s1.jpg', channelId: 'c1', channelNameLocalized: { ar: 'نور' }, width: 1080, height: 1920, duration: 40, isShort: true, isPublic: true })],
      cursor: 's1',
    });
  });

  it('has no next page at the end, and leaves out what is not a Short', () => {
    expect(parseShorts({ items: [null, { title: 'no id' }, { id: 's2', poster: null, channelId: null }], next: null })).toEqual({
      data: [expect.objectContaining({ id: 's2', title: '', thumbnailUrl: '', channelId: '', views: 0 })],
      cursor: null,
    });
  });

  it('is null for anything but a list', () => {
    for (const body of [null, undefined, 'x', {}, { success: false, error: 'shorts_unavailable' }]) expect(parseShorts(body)).toBeNull();
  });
});
