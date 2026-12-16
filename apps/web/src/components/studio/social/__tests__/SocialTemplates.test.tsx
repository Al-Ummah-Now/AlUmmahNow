import { fireEvent, render, screen, within } from '@testing-library/react';
import { STUDIO_EN, type SocialAccountView, type SocialPreview } from '@al-ummah/shared-types';
import { SocialTemplates } from '../SocialTemplates';

jest.mock('@/hooks/useLanguage', () => ({ useLanguage: () => ({ t: { studio: STUDIO_EN } }) }));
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
});
