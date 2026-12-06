/**
 * The Home tab's published layout (wiki AUN-CHANNEL-DESIGN §7): runs of blocks are drawn by the
 * shared renderer, sections stay ids, links are https only, and a featured item that is no longer
 * public is left out.
 */
import { emptyPageBlock, type ChannelLayoutEntry, type PageBlock } from '@al-ummah/shared-types';
import { channelBlockHref, channelHomeLayout } from '../home-layout';

jest.mock('@/lib/embed/content', () => ({ loadPublicChannelDesign: jest.fn(), loadPublicVideo: jest.fn(), loadPublicPlaylist: jest.fn() }));

const block = <T extends PageBlock['type']>(type: T, id: string, fields: Partial<Extract<PageBlock, { type: T }>>): ChannelLayoutEntry => ({
  kind: 'block',
  block: { ...emptyPageBlock(type, id), ...fields } as PageBlock,
});
const section = (id: string): ChannelLayoutEntry => ({ kind: 'section', id: `e-${id}`, sectionId: id });

describe('channelHomeLayout', () => {
  it('groups runs of blocks between sections, in order', () => {
    const layout = [
      block('hero', 'hero-1', { title: 'Welcome to the circle' }),
      block('quote', 'q-1', { text: 'Seek knowledge from the cradle to the grave' }),
      section('s-videos'),
      block('markdown', 'about-1', { text: 'We teach **tajweed** every week.' }),
    ];
    const { entries } = channelHomeLayout(layout, 'en', new Map());
    expect(entries.map((e) => (e.kind === 'blocks' ? `blocks:${e.key}` : `section:${e.sectionId}`))).toEqual(['blocks:hero-1', 'section:s-videos', 'blocks:about-1']);
    const first = entries[0] as { html: string };
    expect(first.html).toContain('Welcome to the circle');
    expect(first.html).toContain('Seek knowledge');
    // The channel header has the page's h1
    expect(first.html).not.toContain('<h1');
  });

  it('leaves out incomplete blocks, and a run that renders nothing', () => {
    const { entries } = channelHomeLayout([block('cta', 'c-1', { label: '', url: '' }), section('s-1')], 'en', new Map());
    expect(entries).toEqual([{ kind: 'section', sectionId: 's-1' }]);
  });

  it('links: https only', () => {
    expect(channelBlockHref('https://example.org/donate')).toBe('https://example.org/donate');
    expect(channelBlockHref('/contact/')).toBeNull();
    expect(channelBlockHref('javascript:alert(1)')).toBeNull();
    const { entries } = channelHomeLayout([block('cta', 'c-1', { heading: 'Support us', label: 'Donate', url: 'http://example.org' })], 'en', new Map());
    expect(JSON.stringify(entries)).not.toContain('http://example.org');
  });

  it('a featured video opens here, in the page language; one no longer public is left out', () => {
    const snapshots = new Map([['video:vid_1', { title: 'Tafsir of al-Fatiha', thumbnail_url: '/thumb/vid_1.jpg', channel_name: null }], ['video:vid_gone', undefined]]);
    const { entries } = channelHomeLayout([block('video', 'v-1', { kind: 'video', ref_id: 'vid_1' }), block('video', 'v-2', { kind: 'video', ref_id: 'vid_gone' })], 'ar', snapshots);
    const html = (entries[0] as { html: string }).html;
    expect(html).toContain('href="/ar/video/vid_1"');
    expect(html).toContain('Tafsir of al-Fatiha');
    expect(html).not.toContain('vid_gone');
  });

  it('escapes the owner text', () => {
    const { entries } = channelHomeLayout([block('quote', 'q-1', { text: '<img src=x onerror=alert(1)>' })], 'en', new Map());
    expect((entries[0] as { html: string }).html).not.toContain('<img src=x');
  });
});
