/** Channel design drafts (src/channel-design.ts, wiki AUN-CHANNEL-DESIGN §4, §7). */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ChannelDesignError, DEFAULT_CHANNEL_DESIGN, MAX_CHANNEL_LAYOUT, channelDesignKeys, channelDesignModesList, layoutFromSections, layoutSectionIds,
  normalizeChannelDesign, themeIdOf,
} from '../src/channel-design.ts';

const hero = (id = 'hero-1', extra: Record<string, unknown> = {}) => ({ kind: 'block', block: { id, type: 'hero', title: 'Lessons', eyebrow: '', subtitle: '', background: 'gradient', media_id: null, alt: '', height: 'm', buttons: [], ...extra } });
const fieldOf = (fn: () => unknown) => {
  try { fn(); } catch (e) { assert.ok(e instanceof ChannelDesignError); return (e as ChannelDesignError).field; }
  assert.fail('expected a ChannelDesignError');
};

describe('normalizeChannelDesign', () => {
  it('fills the defaults', () => {
    // v2's palette, style and backdrop are optional: absent, they read as null (the theme's own)
    assert.deepEqual(normalizeChannelDesign({}), { ...DEFAULT_CHANNEL_DESIGN, palette: null, style: null, backdrop: null });
  });

  it('keeps a full design, lower-casing the colour', () => {
    const d = normalizeChannelDesign({ v: 1, themeRef: 'nahas@1.0.0', modes: 'light', accent: '#1F8A70', font: 'naskh', layout: [hero(), { kind: 'section', id: 's-1', sectionId: 'sec_A' }] }, { themeRefs: ['nahas@1.0.0'], sectionIds: ['sec_A'] });
    assert.equal(d.accent, '#1f8a70');
    assert.equal(d.modes, 'light');
    assert.equal(d.layout?.length, 2);
    assert.equal(d.layout?.[0].kind, 'block');
    assert.deepEqual(d.layout?.[1], { kind: 'section', id: 's-1', sectionId: 'sec_A' });
  });

  it('refuses each bad field by name', () => {
    assert.equal(fieldOf(() => normalizeChannelDesign(null)), 'body');
    assert.equal(fieldOf(() => normalizeChannelDesign({ v: 2 })), 'v');
    assert.equal(fieldOf(() => normalizeChannelDesign({ themeRef: 'Nahas' })), 'themeRef');
    assert.equal(fieldOf(() => normalizeChannelDesign({ themeRef: 'nahas@1.0.0' }, { themeRefs: ['zujaj@1.0.0'] })), 'themeRef');
    assert.equal(fieldOf(() => normalizeChannelDesign({ modes: 'system' })), 'modes');
    assert.equal(fieldOf(() => normalizeChannelDesign({ accent: 'red' })), 'accent');
    assert.equal(fieldOf(() => normalizeChannelDesign({ accent: '#fff' })), 'accent');
    assert.equal(fieldOf(() => normalizeChannelDesign({ font: 'comic' })), 'font');
    assert.equal(fieldOf(() => normalizeChannelDesign({ layout: 'x' })), 'layout');
  });

  it('allows only channel block types, without CMS media', () => {
    assert.equal(fieldOf(() => normalizeChannelDesign({ layout: [{ kind: 'block', block: { id: 'l', type: 'layout', columns: 2, items: [] } }] })), 'layout');
    assert.equal(fieldOf(() => normalizeChannelDesign({ layout: [{ kind: 'block', block: { id: 'p', type: 'posts' } }] })), 'layout');
    assert.equal(fieldOf(() => normalizeChannelDesign({ layout: [hero('h', { background: 'image', media_id: 4 })] })), 'layout');
    assert.equal(fieldOf(() => normalizeChannelDesign({ layout: [{ kind: 'block', block: { id: 'x', type: 'markdown', text: '<script>' } }, { kind: 'raw', html: '<b>' }] })), 'layout');
  });

  it('refuses unknown or repeated sections and repeated ids', () => {
    assert.equal(fieldOf(() => normalizeChannelDesign({ layout: [{ kind: 'section', id: 's-1', sectionId: 'nope' }] }, { sectionIds: ['a'] })), 'layout');
    assert.equal(fieldOf(() => normalizeChannelDesign({ layout: [{ kind: 'section', id: 's-1', sectionId: 'a' }, { kind: 'section', id: 's-2', sectionId: 'a' }] })), 'layout');
    assert.equal(fieldOf(() => normalizeChannelDesign({ layout: [hero('dup'), { kind: 'section', id: 'dup', sectionId: 'a' }] })), 'layout');
  });

  it('caps the Home tab', () => {
    const many = Array.from({ length: MAX_CHANNEL_LAYOUT + 1 }, (_, i) => ({ kind: 'section', id: `s-${i}`, sectionId: `sec${i}` }));
    assert.equal(fieldOf(() => normalizeChannelDesign({ layout: many })), 'layout');
  });
});

describe('sections into the layout', () => {
  it('is lossless: every section, in its stored order', () => {
    const sections = [{ id: 'c', position: 2 }, { id: 'a', position: 0 }, { id: 'b', position: 1 }];
    const layout = layoutFromSections(sections);
    assert.deepEqual(layoutSectionIds(layout), ['a', 'b', 'c']);
    // And it passes the validator against the channel's own sections
    assert.deepEqual(normalizeChannelDesign({ layout }, { sectionIds: ['a', 'b', 'c'] }).layout, layout);
  });

  it('keeps the original order for sections without a position', () => {
    assert.deepEqual(layoutSectionIds(layoutFromSections([{ id: 'x' }, { id: 'y' }])), ['x', 'y']);
  });
});

describe('helpers', () => {
  it('themeIdOf, modes, keys', () => {
    assert.equal(themeIdOf('fawanees@1.3.0'), 'fawanees');
    assert.equal(themeIdOf(null), null);
    assert.deepEqual(channelDesignModesList('both'), ['light', 'dark']);
    assert.deepEqual(channelDesignModesList('dark'), ['dark']);
    assert.equal(channelDesignKeys.version('ch1', 7), 'design/ch1/v/000007.json');
  });
});
