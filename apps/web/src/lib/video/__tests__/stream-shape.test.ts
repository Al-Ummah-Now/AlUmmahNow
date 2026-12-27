import { knownShape, learnShape, rememberShape, shapeInPlaylist } from '../stream-shape';

const master = (...sizes: string[]) => `#EXTM3U\n${sizes.map((s) => `#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=${s}\n${s}.m3u8`).join('\n')}\n`;
const answer = (body: string, ok = true) => jest.fn().mockResolvedValue({ ok, text: async () => body });

describe('the shape of a stream', () => {
  it('is that of the largest rendition', () => {
    expect(shapeInPlaylist(master('360x640', '1080x1920'))).toBeCloseTo(9 / 16);
    expect(shapeInPlaylist(master('480x480'))).toBe(1);
    expect(shapeInPlaylist('#EXTM3U\n#EXTINF:2,\n0.ts\n')).toBeNull();
    expect(shapeInPlaylist(master('0x0'))).toBeNull();
  });

  it('is read once', async () => {
    global.fetch = answer(master('720x1280'));
    await learnShape('https://live.example.test/a.m3u8');
    await learnShape('https://live.example.test/a.m3u8');
    expect(knownShape('https://live.example.test/a.m3u8')).toBeCloseTo(9 / 16);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('is looked for again after a failure, which never reaches the page', async () => {
    const url = 'https://live.example.test/b.m3u8';
    global.fetch = jest.fn().mockRejectedValue(new Error('offline'));
    await learnShape(url);
    global.fetch = answer('not yet', false);
    await learnShape(url);
    expect(knownShape(url)).toBeUndefined();
    global.fetch = answer(master('640x360'));
    await learnShape(url);
    expect(knownShape(url)).toBeCloseTo(16 / 9);
  });

  it('is the one the player saw, once it has played', async () => {
    const url = 'https://live.example.test/c.m3u8';
    rememberShape(url, 1);
    global.fetch = answer(master('640x360'));
    await learnShape(url);
    await learnShape(null);
    expect(knownShape(url)).toBe(1);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
