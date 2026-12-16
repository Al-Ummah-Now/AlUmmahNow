/**
 * @jest-environment node
 *
 * Large link previews (2026-11-15): the pure card rules, the source key and the composition calls
 * made on the Images binding (mocked; the real binding is exercised by the local preview renders).
 */
import { avatarLayout, cardLayout, CHANNEL_LOGO_SIZE, CHANNEL_MARGIN, channelLayout, fromBase64Url, imageCardUrl, parseCardPath, videoCardUrl, channelCardUrl, channelCardVersion, channelPicturesVersion, CHANNEL_CARD_REVISION, CARD_VERSION } from '../layout';

describe('channelLayout (owner pick V3: banner covers the card, large logo at the bottom-start corner)', () => {
  const shapes: [string, number, number][] = [['6:1', 3000, 500], ['4:1 (Al Ummah Now)', 2560, 640], ['16:9', 1920, 1080], ['square', 800, 800], ['portrait 9:16', 720, 1280], ['unknown size', 0, 0]];
  it.each(shapes)('%s: banner covers the card, never stretched; logo whole, even margin, mirrored for Arabic', (_name, w, h) => {
    for (const rtl of [false, true]) {
      const { banner, source, logo } = channelLayout(w, h, rtl);
      expect(banner).toEqual({ left: 0, top: 0, width: 1200, height: 630 });
      if (w && h) {
        // a centred crop with the card's shape, inside the banner (cover, never a stretch)
        expect(Math.abs(source.width / source.height - 1200 / 630)).toBeLessThan(0.01);
        expect(source.left).toBeGreaterThanOrEqual(0);
        expect(source.top).toBeGreaterThanOrEqual(0);
        expect(source.left + source.width).toBeLessThanOrEqual(w + 1);
        expect(source.top + source.height).toBeLessThanOrEqual(h + 1);
        expect(Math.abs(source.left - (w - source.left - source.width))).toBeLessThanOrEqual(1);
        expect(Math.abs(source.top - (h - source.top - source.height))).toBeLessThanOrEqual(1);
      }
      // the logo is large and whole, the same margin from its side and the bottom edge
      expect(logo.width).toBe(CHANNEL_LOGO_SIZE);
      expect(logo.height / 630).toBeGreaterThan(0.35);
      const side = rtl ? 1200 - logo.left - logo.width : logo.left;
      expect(side).toBe(CHANNEL_MARGIN);
      expect(630 - logo.top - logo.height).toBe(CHANNEL_MARGIN);
      expect(logo.top).toBeGreaterThanOrEqual(CHANNEL_MARGIN);
      expect(channelLayout(w, h, !rtl).logo.left).toBe(1200 - logo.left - logo.width);
    }
  });

  it('the card URL carries the language only for Arabic', () => {
    expect(channelCardUrl('https://videos.alummahnow.net', 'c1', 'ar')).toBe('https://videos.alummahnow.net/og/c/c1.jpg?lang=ar');
    expect(channelCardUrl('https://videos.alummahnow.net', 'c1', 'en')).toBe('https://videos.alummahnow.net/og/c/c1.jpg');
    // the pictures' version first; a malformed one is dropped
    expect(channelCardUrl('https://videos.alummahnow.net', 'c1', 'ar', 'k3x9')).toBe('https://videos.alummahnow.net/og/c/c1.jpg?v=k3x9&lang=ar');
    expect(channelCardUrl('https://videos.alummahnow.net', 'c1', 'en', 'bad version')).toBe('https://videos.alummahnow.net/og/c/c1.jpg');
    expect(videoCardUrl('https://videos.alummahnow.net', 'v1', 'abc')).toBe('https://videos.alummahnow.net/og/v/v1.jpg?v=abc');
  });

  it('channelCardVersion: short base36, the same for a re-signed picture, new for a new picture', () => {
    const v = channelCardVersion('https://vz.b-cdn.net/a.jpg?token=1&expires=2', 'https://images.alummahnow.net/b.jpg');
    expect(v).toMatch(/^[0-9a-z]{1,7}$/);
    expect(channelCardVersion('https://vz.b-cdn.net/a.jpg?token=9&expires=9', 'https://images.alummahnow.net/b.jpg')).toBe(v);
    expect(channelCardVersion('https://vz.b-cdn.net/a2.jpg', 'https://images.alummahnow.net/b.jpg')).not.toBe(v);
    expect(channelCardVersion(undefined, 'https://images.alummahnow.net/b.jpg')).not.toBe(channelCardVersion('https://images.alummahnow.net/b.jpg', undefined));
  });
});
import { stableSourceKey } from '../source-key';
import { composeChannelCard, composeImageCard, type ImagesLike, type TransformerLike } from '../compose';
import { circleMask, encodePng, solid } from '../png';

describe('png', () => {
  it('encodes RGBA with a valid signature, IHDR size and chunk CRCs', async () => {
    const png = await encodePng(3, 2, solid(3, 2, '#093041'));
    expect(Array.from(png.slice(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const view = new DataView(png.buffer);
    expect(String.fromCharCode(...png.slice(12, 16))).toBe('IHDR');
    expect([view.getUint32(16), view.getUint32(20), png[24], png[25]]).toEqual([3, 2, 8, 6]);
    expect(String.fromCharCode(...png.slice(-8, -4))).toBe('IEND');
    expect(view.getUint32(png.length - 4)).toBe(0xae426082); // the fixed CRC of IEND
    await expect(encodePng(3, 3, new Uint8Array(4))).rejects.toThrow();
  });

  it('cuts a circle: corners transparent, centre untouched', () => {
    const px = circleMask(10, new Uint8Array(10 * 10 * 4).fill(255));
    expect(px[3]).toBe(0);
    expect(px[(5 * 10 + 5) * 4 + 3]).toBe(255);
    expect(solid(1, 1, '#093041')).toEqual(new Uint8Array([9, 48, 65, 255]));
  });
});

describe('cardLayout', () => {
  it('fills the card with a landscape frame (16:9 and wider crop a little)', () => {
    expect(cardLayout(1920, 1080)).toEqual({ kind: 'fill' });
    expect(cardLayout(1280, 720)).toEqual({ kind: 'fill' });
    expect(cardLayout(1200, 630)).toEqual({ kind: 'fill' });
  });

  it('frames a Short centred at full card height', () => {
    expect(cardLayout(720, 1280)).toEqual({ kind: 'framed', width: 354, height: 630, left: 423, top: 0 });
    expect(cardLayout(1080, 1920)).toEqual({ kind: 'framed', width: 354, height: 630, left: 423, top: 0 });
  });

  it('frames a square picture and a 4:3 one; a panorama is framed across the width', () => {
    expect(cardLayout(800, 800)).toEqual({ kind: 'framed', width: 630, height: 630, left: 285, top: 0 });
    expect(cardLayout(1024, 768)).toMatchObject({ kind: 'framed', height: 630, top: 0 });
    expect(cardLayout(3000, 1000)).toEqual({ kind: 'framed', width: 1200, height: 400, left: 0, top: 115 });
  });

  it('an unknown size fills (the binding crops whatever it is)', () => {
    expect(cardLayout(0, 0)).toEqual({ kind: 'fill' });
  });

  it('centres a 420px avatar', () => {
    expect(avatarLayout()).toEqual({ kind: 'avatar', size: 420, left: 390, top: 105 });
  });
});

describe('card URLs', () => {
  it('builds and parses /og paths', () => {
    expect(videoCardUrl('https://videos.alummahnow.net/', 'v1')).toBe('https://videos.alummahnow.net/og/v/v1.jpg');
    expect(channelCardUrl('https://videos.alummahnow.net', 'c1')).toBe('https://videos.alummahnow.net/og/c/c1.jpg');
    expect(parseCardPath('/og/v/55e83716-15ca-41d9-af12-12d7a7e44e79.jpg')).toEqual({ kind: 'v', id: '55e83716-15ca-41d9-af12-12d7a7e44e79' });
    expect(parseCardPath('/og/x/v1.jpg')).toBeNull();
    expect(parseCardPath('/og/v/../a.jpg')).toBeNull();
  });

  it('round-trips an image URL (Arabic file names too) through base64url', () => {
    const src = 'https://images.alummahnow.net/covers/صورة.jpg?width=1280';
    const url = imageCardUrl('https://videos.alummahnow.net', src);
    const parsed = parseCardPath(new URL(url).pathname);
    expect(parsed?.kind).toBe('i');
    expect(fromBase64Url(parsed!.id)).toBe(src);
    expect(fromBase64Url('%%%')).toBeNull();
  });
});

describe('stableSourceKey', () => {
  it('drops Bunny signatures (query and path form), keeps the picture', () => {
    expect(stableSourceKey('https://vz-1.b-cdn.net/v1/thumbnail_2.jpg?token=a&expires=1')).toBe('https://vz-1.b-cdn.net/v1/thumbnail_2.jpg');
    expect(stableSourceKey('https://vz-1.b-cdn.net/bcdn_token=T&expires=9&token_path=%2Fv1%2F/v1/thumbnail.jpg')).toBe('https://vz-1.b-cdn.net/v1/thumbnail.jpg');
    expect(stableSourceKey('https://images.alummahnow.net/a.jpg?width=1280')).toBe('https://images.alummahnow.net/a.jpg?width=1280');
  });
});

/** A recording fake of the Images binding */
function fakeImages(size: { width: number; height: number }, rgbaSize = 0) {
  const calls: unknown[] = [];
  const drawn: number[][] = [];
  const transformer = (name: string): TransformerLike => {
    const t: TransformerLike = {
      transform: (o) => { calls.push([name, 'transform', o]); return t; },
      draw: (img, o) => {
        calls.push([name, 'draw', o]);
        if (img instanceof ReadableStream) void new Response(img).arrayBuffer().then((b) => drawn.push(Array.from(new Uint8Array(b))));
        return t;
      },
      output: async (o) => {
        calls.push([name, 'output', o]);
        const body = o.format === 'rgba' ? new Uint8Array(rgbaSize * rgbaSize * 4).fill(200) : new Uint8Array([0xff, 0xd8]);
        return { image: () => new Response(body).body as ReadableStream<Uint8Array> };
      },
    };
    return t;
  };
  let n = 0;
  const images: ImagesLike = { info: async () => size, input: () => transformer(`in${n++}`) };
  return { images, calls, drawn };
}

describe('compose', () => {
  const bytes = new Uint8Array([1, 2, 3]).buffer;

  it('a landscape frame: one crop to 1200x630, JPEG', async () => {
    const { images, calls } = fakeImages({ width: 1920, height: 1080 });
    const out = await composeImageCard(images, bytes);
    expect(out.byteLength).toBe(2);
    expect(calls).toEqual([
      ['in0', 'transform', { width: 1200, height: 630, fit: 'cover', gravity: 'center' }],
      ['in0', 'output', { format: 'image/jpeg', quality: 82 }],
    ]);
  });

  it('a Short: its whole frame centred on a blurred copy of itself, nothing else drawn', async () => {
    const { images, calls } = fakeImages({ width: 720, height: 1280 });
    await composeImageCard(images, bytes);
    expect(calls).toEqual([
      ['in0', 'transform', { width: 354, height: 630, fit: 'scale-down' }],
      ['in1', 'transform', { width: 1200, height: 630, fit: 'cover', blur: 40, brightness: 0.55 }],
      ['in1', 'draw', { top: 0, left: 423 }],
      ['in1', 'output', { format: 'image/jpeg', quality: 82 }],
    ]);
  });

  it('a channel: the banner covering the card, the large round logo at its bottom-start corner (mirrored for Arabic)', async () => {
    const a = fakeImages({ width: 2560, height: 640 }, 232);
    await composeChannelCard(a.images, bytes, bytes);
    // in0: the banner, in1: the page canvas, in2: the logo
    expect(a.calls).toEqual([
      ['in0', 'transform', { width: 1200, height: 630, fit: 'cover', gravity: 'center' }],
      ['in1', 'draw', { top: 0, left: 0 }],
      ['in2', 'transform', { width: 232, height: 232, fit: 'cover', gravity: 'center' }],
      ['in2', 'output', { format: 'rgba' }],
      ['in1', 'draw', { top: 358, left: 40 }],
      ['in1', 'output', { format: 'image/jpeg', quality: 82 }],
    ]);
    expect(a.drawn.at(-1)?.slice(0, 4)).toEqual([0x89, 0x50, 0x4e, 0x47]);
    const ar = fakeImages({ width: 2560, height: 640 }, 232);
    await composeChannelCard(ar.images, bytes, bytes, true);
    expect(ar.calls).toContainEqual(['in1', 'draw', { top: 358, left: 1200 - 40 - 232 }]);
  });

  it('a channel without a banner: the logo centred on the page colour; without a logo: the banner alone', async () => {
    const b = fakeImages({ width: 800, height: 800 }, 420);
    await composeChannelCard(b.images, bytes, null);
    expect(b.calls).toEqual([
      ['in1', 'transform', { width: 420, height: 420, fit: 'cover', gravity: 'center' }],
      ['in1', 'output', { format: 'rgba' }],
      ['in0', 'draw', { top: 105, left: 390 }],
      ['in0', 'output', { format: 'image/jpeg', quality: 82 }],
    ]);
    const c = fakeImages({ width: 2560, height: 640 });
    await composeChannelCard(c.images, null, bytes);
    expect(c.calls).toEqual([
      ['in0', 'transform', { width: 1200, height: 630, fit: 'cover', gravity: 'center' }],
      ['in1', 'draw', { top: 0, left: 0 }],
      ['in1', 'output', { format: 'image/jpeg', quality: 82 }],
    ]);
    await expect(composeChannelCard(c.images, null, null)).rejects.toThrow();
  });
});

describe('channelPicturesVersion', () => {
  it('is the pictures\' version for this card build: a new build gives every channel a new card URL', () => {
    const a = 'https://images.alummahnow.net/a.jpg';
    const c = 'https://images.alummahnow.net/c.jpg';
    expect(channelPicturesVersion(a, c)).toMatch(CARD_VERSION);
    expect(channelPicturesVersion(a, c)).toBe(channelCardVersion(CHANNEL_CARD_REVISION, a, c));
    expect(channelPicturesVersion(a, c)).not.toBe(channelCardVersion(a, c));
    expect(channelPicturesVersion(a, undefined)).not.toBe(channelPicturesVersion(a, c));
  });
});
