import { watchIdFromPath } from '../WatchShell';

jest.mock('@/components/video/WatchPageContent', () => () => null);

describe('watchIdFromPath', () => {
  it('reads the video id of a watch page', () => {
    expect(watchIdFromPath('/en/video/abc-123')).toBe('abc-123');
    expect(watchIdFromPath('/ar/video/abc-123/')).toBe('abc-123');
  });
  it('reads the legacy /video?vid= form', () => {
    expect(watchIdFromPath('/en/video', 'abc-123')).toBe('abc-123');
    expect(watchIdFromPath('/ar/video/', 'abc-123')).toBe('abc-123');
  });
  it('reads the id of a Short, but /shorts/newest only leads to one', () => {
    expect(watchIdFromPath('/en/shorts/abc-123')).toBe('abc-123');
    expect(watchIdFromPath('/en/shorts/newest')).toBeNull();
    expect(watchIdFromPath('/ar/shorts/newest/')).toBeNull();
  });
  it('leaves the editor and a legacy URL with no video alone', () => {
    expect(watchIdFromPath('/en/video/abc-123/edit', 'x')).toBeNull();
    expect(watchIdFromPath('/en/video')).toBeNull();
    expect(watchIdFromPath(null)).toBeNull();
  });
});
