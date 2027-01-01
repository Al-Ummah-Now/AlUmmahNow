/** @jest-environment node */
import { headers } from 'next/headers';
import OpenInAppTestPage, { metadata } from '../page';
import { staticSitemapXml } from '@/lib/seo/sitemaps';

jest.mock('next/navigation', () => jest.requireActual('next/navigation'));
jest.mock('next/headers', () => ({ headers: jest.fn() }));

const environment = process.env.NEXTJS_ENV;
afterEach(() => { process.env.NEXTJS_ENV = environment; });
const open = (name: string) => {
  process.env.NEXTJS_ENV = name;
  jest.mocked(headers).mockResolvedValue(new Headers({ host: 'localhost' }) as never);
  return OpenInAppTestPage({ params: Promise.resolve({ locale: 'en' }), searchParams: Promise.resolve({}) });
};

it.each(['production', 'stage'])('does not exist on %s', async (name) => {
  await expect(open(name)).rejects.toMatchObject({ digest: 'NEXT_HTTP_ERROR_FALLBACK;404' });
});
it('is on QA, kept out of search engines', async () => {
  await expect(open('qa')).resolves.toBeTruthy();
  expect(metadata.robots).toEqual({ index: false, follow: false });
});
it('is in no sitemap', () => {
  expect(staticSitemapXml('https://site.example.test', { apps: true })).not.toContain('/dev');
});
