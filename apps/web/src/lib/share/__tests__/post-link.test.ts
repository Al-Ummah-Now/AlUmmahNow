import { postLink } from '../post-link';

jest.mock('@/lib/runtime-config', () => ({ getShortLinkUrl: () => 'https://alummahnow.link' }));

const page = (lang: string) => `${window.location.origin}/${lang}/post/p1`;

describe('postLink', () => {
  it('a published post for everyone: the short link, in the page language', () => {
    for (const post of [{ id: 'p1', visibility: 'public', status: 'published' }, { id: 'p1' }]) {
      expect(postLink(post as never, 'en')).toBe('https://alummahnow.link/p/p1');
      expect(postLink(post as never, 'ar')).toBe('https://alummahnow.link/p/p1?lang=ar');
    }
  });

  it.each([
    { visibility: 'subscribers', status: 'published' },
    { visibility: 'members', status: 'published' },
    { visibility: 'public', status: 'scheduled' },
  ])('any other post ($visibility, $status): its own page', (over) => {
    for (const lang of ['en', 'ar']) expect(postLink({ id: 'p1', ...over } as never, lang)).toBe(page(lang));
  });
});
