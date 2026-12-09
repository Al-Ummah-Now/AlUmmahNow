/** Channel design v2 (src/channel-design.ts): palette, page look, backdrop, the image library and image blocks. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  CHANNEL_BACKDROP_OPACITY, CHANNEL_DESIGN_MAX_IMAGES, CHANNEL_LAYOUT_BLOCK_TYPES, ChannelDesignError, channelBlockMediaIds, channelDesignKeys, channelDesignMedia,
  channelDesignSummary, collectChannelDesignImageIds, normalizeChannelDesign, type ChannelDesignImage, type PublishedChannelDesign,
} from '../src/channel-design.ts';
import { DESIGN_STUDIO_AR, DESIGN_STUDIO_EN } from '../src/i18n-channel-design.ts';

const IMG_A = 'img_aaaaaaaa';
const IMG_B = 'img_bbbbbbbb';
const IMG_C = 'img_cccccccc';

const fail = (fn: () => unknown): ChannelDesignError => {
  try { fn(); } catch (e) { assert.ok(e instanceof ChannelDesignError, String(e)); return e as ChannelDesignError; }
  assert.fail('expected a ChannelDesignError');
};
const block = (b: Record<string, unknown>) => ({ kind: 'block', block: b });

describe('palette', () => {
  it('lower-cases every colour and drops empty ones', () => {
    const d = normalizeChannelDesign({ palette: { light: { background: '#FAFAFA', surface: '', primary: null, text: '#10222E' }, dark: { secondary: '#ABCDEF' } } });
    assert.deepEqual(d.palette, { light: { background: '#fafafa', text: '#10222e' }, dark: { secondary: '#abcdef' } });
  });

  it('is null when nothing is set', () => {
    assert.equal(normalizeChannelDesign({ palette: { light: {}, dark: null } }).palette, null);
    assert.equal(normalizeChannelDesign({ palette: null }).palette, null);
  });

  it('refuses bad colours and unknown keys, naming palette', () => {
    for (const palette of [{ light: { background: 'red' } }, { light: { text: '#fff' } }, { dusk: {} }, { dark: { border: '#000000' } }, 'x', [], { light: 'x' }]) {
      assert.equal(fail(() => normalizeChannelDesign({ palette })).field, 'palette', JSON.stringify(palette));
    }
  });
});

describe('style', () => {
  it('keeps the chosen corners and surfaces', () => {
    assert.deepEqual(normalizeChannelDesign({ style: { corners: 'pill', surfaces: 'glass' } }).style, { corners: 'pill', surfaces: 'glass' });
    assert.deepEqual(normalizeChannelDesign({ style: { corners: 'sharp', surfaces: null } }).style, { corners: 'sharp' });
    assert.equal(normalizeChannelDesign({ style: {} }).style, null);
  });

  it('refuses unknown values', () => {
    assert.equal(fail(() => normalizeChannelDesign({ style: { corners: 'round' } })).field, 'style');
    assert.equal(fail(() => normalizeChannelDesign({ style: { surfaces: 'metal' } })).field, 'style');
    assert.equal(fail(() => normalizeChannelDesign({ style: { shadow: 'big' } })).field, 'style');
  });
});

describe('backdrop', () => {
  it('fills fit and opacity, rounds the opacity, keeps position', () => {
    const d = normalizeChannelDesign({ backdrop: { light: { imageId: IMG_A }, dark: { imageId: IMG_B, fit: 'tile', opacity: 0.333, position: 'top' } } });
    assert.deepEqual(d.backdrop, {
      light: { imageId: IMG_A, fit: 'cover', opacity: CHANNEL_BACKDROP_OPACITY.default },
      dark: { imageId: IMG_B, fit: 'tile', opacity: 0.33, position: 'top' },
    });
  });

  it('refuses URLs, bad fits, out-of-range opacity and bad positions', () => {
    for (const light of [
      { imageId: 'https://evil.example/x.png' }, { imageId: 'short' }, { imageId: IMG_A, fit: 'stretch' },
      { imageId: IMG_A, opacity: 0.01 }, { imageId: IMG_A, opacity: 0.9 }, { imageId: IMG_A, opacity: '0.3' }, { imageId: IMG_A, position: 'bottom' },
    ]) {
      assert.equal(fail(() => normalizeChannelDesign({ backdrop: { light } })).field, 'backdrop', JSON.stringify(light));
    }
  });
});

describe('image blocks', () => {
  it('offers image, gallery and columns on a channel', () => {
    for (const t of ['image', 'gallery', 'columns'] as const) assert.ok(CHANNEL_LAYOUT_BLOCK_TYPES.includes(t));
    assert.ok(!(CHANNEL_LAYOUT_BLOCK_TYPES as readonly string[]).includes('layout'));
    assert.ok(!(CHANNEL_LAYOUT_BLOCK_TYPES as readonly string[]).includes('posts'));
  });

  it('keeps channel image ids on hero, image, columns, gallery and card items', () => {
    const d = normalizeChannelDesign({
      backdrop: { dark: { imageId: IMG_C } },
      layout: [
        block({ id: 'h', type: 'hero', title: 'Hi', background: 'image', media_id: IMG_A }),
        block({ id: 'i', type: 'image', media_id: IMG_B, alt: 'A mosque' }),
        block({ id: 'c', type: 'columns', text: 'Text', media_id: IMG_A }),
        block({ id: 'g', type: 'gallery', columns: 2, items: [{ media_id: IMG_A }, { media_id: IMG_C }, { media_id: null }] }),
        block({ id: 'k', type: 'cardgrid', items: [{ title: 'One', media_id: IMG_B }, { title: 'Two' }] }),
      ],
    });
    const blocks = d.layout!.map((e) => (e.kind === 'block' ? e.block : null)) as Record<string, any>[];
    assert.equal(blocks[0].media_id, IMG_A);
    assert.equal(blocks[1].media_id, IMG_B);
    assert.equal(blocks[1].alt, 'A mosque');
    assert.equal(blocks[2].media_id, IMG_A);
    assert.deepEqual(blocks[3].items.map((x: any) => x.media_id), [IMG_A, IMG_C, null]);
    assert.deepEqual(blocks[4].items.map((x: any) => x.media_id), [IMG_B, null]);
    assert.deepEqual(collectChannelDesignImageIds(d), [IMG_C, IMG_A, IMG_B]);
  });

  it('ignores an image on a hero whose background is not an image', () => {
    const d = normalizeChannelDesign({ layout: [block({ id: 'h', type: 'hero', title: 'Hi', background: 'gradient', media_id: IMG_A })] });
    const hero = (d.layout![0] as { block: { media_id: unknown } }).block;
    assert.equal(hero.media_id, null);
    assert.deepEqual(channelBlockMediaIds(hero as never), []);
  });

  it('refuses URLs and CMS library numbers as media', () => {
    for (const media_id of ['https://cdn.example/x.png', 4, '../../etc', 'a b c d e f g h']) {
      assert.equal(fail(() => normalizeChannelDesign({ layout: [block({ id: 'i', type: 'image', media_id })] })).field, 'layout', String(media_id));
      assert.equal(fail(() => normalizeChannelDesign({ layout: [block({ id: 'g', type: 'gallery', items: [{ media_id }] })] })).field, 'layout', String(media_id));
    }
  });
});

describe('media snapshot and summary', () => {
  const image = (id: string, status: ChannelDesignImage['status'], extra: Partial<ChannelDesignImage> = {}): ChannelDesignImage => ({
    id, url: `https://images.alummahnow.net/channel-design/ch1/${id}.png`, alt: `alt ${id}`, contentType: 'image/png', bytes: 10, status, createdAt: '2026-12-01T00:00:00.000Z', ...extra,
  });

  it('snapshots only named images that passed their check', () => {
    const design = normalizeChannelDesign({ backdrop: { light: { imageId: IMG_A } }, layout: [block({ id: 'g', type: 'gallery', items: [{ media_id: IMG_B }, { media_id: IMG_C }] })] });
    const media = channelDesignMedia(design, [image(IMG_A, 'approved', { width: 1600, height: 900 }), image(IMG_B, 'pending'), image(IMG_C, 'rejected'), image('img_unused1', 'approved')]);
    assert.deepEqual(Object.keys(media), [IMG_A], 'pending and rejected images are not shown');
    assert.deepEqual(media[IMG_A], { url: `https://images.alummahnow.net/channel-design/ch1/${IMG_A}.png`, alt: `alt ${IMG_A}`, width: 1600, height: 900 });
    assert.equal(channelDesignMedia(design, [image(IMG_B, 'approved')])[IMG_B].width, null);
  });

  it('a v1 design summary is unchanged; v2 flags palette and backdrop', () => {
    const v1 = { v: 1, themeRef: 'nahas@1.0.0', modes: 'both', accent: '#1f8a70', font: 'theme', layout: null, version: 3, publishedAt: '', publishedBy: 'u', derivedFor: 'nahas@1.0.0', vars: {}, varsMore: {}, tokens: {}, checks: {}, clamped: [] } as PublishedChannelDesign;
    assert.deepEqual(Object.keys(channelDesignSummary(v1)!), ['version', 'themeId', 'modes', 'accent', 'font', 'derivedFor', 'tokens']);
    const v2 = { ...v1, palette: { dark: { background: '#101010' } }, backdrop: { light: { imageId: IMG_A, fit: 'cover', opacity: 0.25 } } } as PublishedChannelDesign;
    const s = channelDesignSummary(v2)!;
    assert.equal(s.hasCustomPalette, true);
    assert.equal(s.hasBackdrop, true);
    assert.equal(channelDesignSummary({ ...v1, palette: { light: {} } } as PublishedChannelDesign)!.hasCustomPalette, undefined);
  });

  it('keys and limits', () => {
    assert.equal(channelDesignKeys.images('ch1'), 'design/ch1/images.json');
    assert.equal(CHANNEL_DESIGN_MAX_IMAGES, 24);
  });
});

describe('Studio strings', () => {
  it('Arabic has every English key, and no «فيديو»', () => {
    assert.deepEqual(Object.keys(DESIGN_STUDIO_AR).sort(), Object.keys(DESIGN_STUDIO_EN).sort());
    for (const [k, v] of Object.entries(DESIGN_STUDIO_AR)) assert.ok(!/فيديو/.test(v), k);
    for (const k of ['blockImage', 'blockGallery', 'blockColumns', 'lookCornersPill', 'lookSurfacesGlass', 'paletteApplyBrandKit', 'backdropFitTile', 'imagesPending', 'imagesEmpty'] as const) {
      assert.ok(DESIGN_STUDIO_EN[k] && DESIGN_STUDIO_AR[k], k);
    }
  });
});
