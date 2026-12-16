import { fireEvent, render, screen, within } from '@testing-library/react';
import { STUDIO_AR, STUDIO_EN, type SocialAccountView, type SocialPreview } from '@al-ummah/shared-types';
import { SocialTemplates } from '../SocialTemplates';

let mockUiStudio: typeof STUDIO_EN = STUDIO_EN;
jest.mock('@/hooks/useLanguage', () => ({ useLanguage: () => ({ t: { studio: mockUiStudio } }) }));
afterEach(() => { mockUiStudio = STUDIO_EN; });
jest.mock('@/lib/studio/social-client', () => ({ socialClient: {} }));

const account = (network: SocialAccountView['network']): SocialAccountView => ({
  id: `a-${network}`,
  channelId: 'c1',
  network,
  handle: '@noor',
  displayName: 'Noor',
  language: 'en',
  status: 'active',
  connectedAt: '2026-12-15T00:00:00.000Z',
  rules: [{ event: 'post', enabled: true, format: 'link', includeLink: false }],
});

const preview = (images?: number, text = 'Actions are by intentions.'): SocialPreview => ({
  channel: { en: 'Noor', ar: 'نور' },
  channelUrl: { en: 'https://v.example/en/@noor', ar: 'https://v.example/ar/@noor' },
  items: { post: { title: { en: 'Card', ar: 'Card' }, text, url: { en: 'https://s.example/p/1', ar: 'https://s.example/p/1?lang=ar' }, ...(images ? { images } : {}) } },
});

describe('Post text preview, a post with cards (owner 2026-12-15)', () => {
  it('shows how the newest post\'s cards go out on each network, in order', () => {
    render(<SocialTemplates channelId="c1" locale="en" templates={[]} accounts={[account('telegram'), account('x')]} preview={preview(12)} onTemplates={() => {}} />);
    // X is the first tab (site order)
    expect(screen.getByTestId('social-preview-images-post-en').textContent).toBe('Images: 12. Posts in the thread, in order: 4 + 4 + 4.');
    fireEvent.click(within(screen.getByTestId('social-preview-post-en')).getByTestId('social-preview-tab-telegram'));
    expect(screen.getByTestId('social-preview-images-post-en').textContent).toBe('Images: 12. Albums, in order: 6 + 6.');
  });

  it('Telegram: a text longer than a caption follows the albums as a reply', () => {
    render(<SocialTemplates channelId="c1" locale="en" templates={[]} accounts={[account('telegram')]} preview={preview(3, 'a'.repeat(1100))} onTemplates={() => {}} />);
    expect(screen.getByTestId('social-preview-images-post-en').textContent).toBe('Images: 3. Albums, in order: 3. The text is longer than a caption, so it follows the albums as a reply.');
  });

  it('nothing for a post without images', () => {
    render(<SocialTemplates channelId="c1" locale="en" templates={[]} accounts={[account('telegram')]} preview={preview()} onTemplates={() => {}} />);
    expect(screen.queryByTestId('social-preview-images-post-en')).toBeNull();
  });

  it('the Arabic template previews the Arabic copy of a post published in both languages', () => {
    const both: SocialPreview = {
      ...preview(12, 'Ten sayings on patience.'),
      items: {
        post: {
          title: { en: 'Ten sayings on patience', ar: 'عشرة أقوال في الصبر' },
          text: 'Ten sayings on patience.',
          images: 12,
          url: { en: 'https://s.example/p/1', ar: 'https://s.example/p/2?lang=ar' },
          byLanguage: { ar: { text: 'عشرة أقوال في الصبر، في كل بطاقة قول.', images: 4 } },
        },
      },
    };
    render(<SocialTemplates channelId="c1" locale="en" templates={[]} accounts={[account('telegram')]} preview={both} onTemplates={() => {}} />);
    expect(screen.getByTestId('social-preview-text-post-ar').textContent).toContain('عشرة أقوال في الصبر، في كل بطاقة قول.');
    expect(screen.getByTestId('social-preview-text-post-ar').textContent).not.toContain('Ten sayings');
    expect(screen.getByTestId('social-preview-images-post-ar').textContent).toBe('Images: 4. Albums, in order: 4.');
    expect(screen.getByTestId('social-preview-text-post-en').textContent).toContain('Ten sayings on patience.');
    expect(screen.getByTestId('social-preview-images-post-en').textContent).toBe('Images: 12. Albums, in order: 6 + 6.');
  });
});

describe('Post text preview, the cover each network gets (#2590)', () => {
  const COVER = 'https://v.example/thumb/v1.jpg';
  const CARD = 'https://v.example/og/v/v1.jpg';
  const videoAccount = (network: SocialAccountView['network'], format: 'link' | 'video' = 'link'): SocialAccountView => ({
    ...account(network),
    rules: [{ event: 'video', enabled: true, format, includeLink: false }],
  });
  const withVideo = (title = 'Tafsir of al-Fatiha'): SocialPreview => ({
    channel: { en: 'Noor', ar: 'نور' },
    channelUrl: { en: 'https://v.example/en/@noor', ar: 'https://v.example/ar/@noor' },
    channelCard: { en: 'https://v.example/og/c/c1.jpg', ar: 'https://v.example/og/c/c1.jpg?lang=ar' },
    items: { video: { title: { en: title, ar: 'تفسير الفاتحة' }, url: { en: 'https://s.example/v/1', ar: 'https://s.example/v/1?lang=ar' }, cover: COVER, card: { en: CARD, ar: CARD } } },
  });
  const box = (lang: 'en' | 'ar' = 'en') => within(screen.getByTestId(`social-preview-video-${lang}`));
  const pick = (network: string, lang: 'en' | 'ar' = 'en') => fireEvent.click(box(lang).getByTestId(`social-preview-tab-${network}`));

  it('Telegram: the cover is the photo and the text its caption, counted against the 1,024-character caption', () => {
    render(<SocialTemplates channelId="c1" locale="en" templates={[]} accounts={[videoAccount('telegram')]} preview={withVideo()} onTemplates={() => {}} />);
    const photo = box().getByTestId('social-preview-photo-video-en');
    expect(within(photo).getByTestId('social-preview-image').getAttribute('src')).toBe(COVER);
    expect(within(photo).getByTestId('social-preview-text-video-en').textContent).toBe('Tafsir of al-Fatiha\n\nhttps://s.example/v/1');
    expect(box().getByTestId('social-preview-count-video-en').textContent).toBe('Caption: 42/1,024');
    expect(box().getByTestId('social-preview-shape-video-en').textContent).toBe('Sent as the cover photo, with the text as its caption.');
    expect(box().queryByTestId('social-preview-reply-video-en')).toBeNull();
  });

  it('Telegram: longer than a caption, the photo goes alone and the text follows as a reply', () => {
    render(<SocialTemplates channelId="c1" locale="en" templates={[]} accounts={[videoAccount('telegram')]} preview={withVideo('a'.repeat(1100))} onTemplates={() => {}} />);
    const photo = box().getByTestId('social-preview-photo-video-en');
    expect(within(photo).queryByTestId('social-preview-text-video-en')).toBeNull();
    expect(within(box().getByTestId('social-preview-reply-video-en')).getByTestId('social-preview-text-video-en').textContent).toContain('a'.repeat(1100));
    expect(box().getByTestId('social-preview-shape-video-en').textContent).toBe('The text is longer than a photo caption (1,024), so it follows the photo as a reply.');
  });

  it('Arabic Studio: the count and note name the photo text, not a comment, in Arabic digits without grouping', () => {
    mockUiStudio = STUDIO_AR as typeof STUDIO_EN;
    render(<SocialTemplates channelId="c1" locale="ar" templates={[]} accounts={[videoAccount('telegram')]} preview={withVideo()} onTemplates={() => {}} />);
    const count = box('ar').getByTestId('social-preview-count-video-ar').textContent ?? '';
    expect(count.startsWith('نص الصورة: ')).toBe(true);
    expect(count).not.toContain('التعليق');
    expect(count).toMatch(/\/١٠٢٤$/);
    expect(count).not.toMatch(/[0-9]/);
    expect(box('ar').getByTestId('social-preview-shape-video-ar').textContent).toBe('يُرسَل الغلاف صورةً، والنص مكتوبًا تحتها.');
  });

  it("X and Mastodon: the page's own card; Bluesky: a card with the cover, uploaded", () => {
    render(<SocialTemplates channelId="c1" locale="en" templates={[]} accounts={[videoAccount('x'), videoAccount('bluesky'), videoAccount('mastodon')]} preview={withVideo()} onTemplates={() => {}} />);
    const card = () => box().getByTestId('social-preview-card-video-en');
    expect(within(card()).getByTestId('social-preview-image').getAttribute('src')).toBe(CARD);
    expect(card().textContent).toContain('s.example');
    expect(card().textContent).toContain('Tafsir of al-Fatiha');
    expect(box().getByTestId('social-preview-shape-video-en').textContent).toBe('X makes this card from the page’s link preview.');
    pick('bluesky');
    expect(within(card()).getByTestId('social-preview-image').getAttribute('src')).toBe(COVER);
    expect(box().getByTestId('social-preview-shape-video-en').textContent).toBe('Link card with the cover, uploaded with the post.');
    pick('mastodon');
    expect(within(card()).getByTestId('social-preview-image').getAttribute('src')).toBe(CARD);
  });

  it('a native video post: no picture of ours; the network shows its own frame', () => {
    render(<SocialTemplates channelId="c1" locale="en" templates={[]} accounts={[videoAccount('telegram', 'video')]} preview={withVideo()} onTemplates={() => {}} />);
    expect(box().queryByTestId('social-preview-image')).toBeNull();
    expect(box().getByTestId('social-preview-shape-video-en').getAttribute('data-shape')).toBe('video');
  });

  it('a sample (nothing of the kind yet): Telegram shows its link preview with the channel card', () => {
    const empty = { ...withVideo(), items: {} };
    render(<SocialTemplates channelId="c1" locale="en" templates={[]} accounts={[videoAccount('telegram')]} preview={empty} onTemplates={() => {}} />);
    expect(within(box().getByTestId('social-preview-card-video-en')).getByTestId('social-preview-image').getAttribute('src')).toBe('https://v.example/og/c/c1.jpg');
    expect(box().getByTestId('social-preview-shape-video-en').textContent).toBe('Telegram’s link preview of the page: no cover to send.');
    expect(within(screen.getByTestId('social-preview-video-ar')).getByTestId('social-preview-image').getAttribute('src')).toBe('https://v.example/og/c/c1.jpg?lang=ar');
  });

  it('a picture that does not load is hidden, not shown broken', () => {
    render(<SocialTemplates channelId="c1" locale="en" templates={[]} accounts={[videoAccount('telegram')]} preview={withVideo()} onTemplates={() => {}} />);
    fireEvent.error(box().getByTestId('social-preview-image'));
    expect(box().queryByTestId('social-preview-image')).toBeNull();
  });
});
