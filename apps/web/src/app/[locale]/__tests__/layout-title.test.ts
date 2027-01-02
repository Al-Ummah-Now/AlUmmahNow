/**
 * @jest-environment node
 *
 * The locale layout writes the site's name into every page title without loading the texts (the whole
 * table of both languages was on the server of every page for it). It must stay the same name as
 * `common.appName`, for every brand.
 */
jest.mock('@/components/ProfileGuard', () => () => null);
jest.mock('@/components/HtmlLocaleAttributes', () => ({ HtmlLocaleAttributes: () => null }));
jest.mock('@/components/analytics/NavigationRecorder', () => ({ NavigationRecorder: () => null }));
jest.mock('@/components/listen/ListenAudioProvider', () => ({ ListenAudioProvider: () => null }));
jest.mock('@/components/common/UndoToastHost', () => () => null);

import { brandName, listTenants } from '@al-ummah/tenancy';
import { getTranslations } from '@/lib/i18n/utils/getTranslations';
import { generateMetadata } from '../layout';

const CONTEXT = Symbol.for('__cloudflare-context__');
const context = globalThis as unknown as Record<symbol, unknown>;
const titleOf = async (locale: string) => (await generateMetadata({ params: Promise.resolve({ locale }) })).title;

afterEach(() => { delete context[CONTEXT]; });

describe('site name in the page titles', () => {
  it.each([['en', 'Al Ummah Now'], ['ar', 'الأمة الآن']] as const)('%s: the name alone, and after a page\'s own title', async (locale, name) => {
    expect(await titleOf(locale)).toEqual({ default: name, template: `%s | ${name}` });
  });

  it.each(listTenants().flatMap((tenant) => (['en', 'ar'] as const).map((locale) => ({ id: tenant.id, tenant, locale }))))('$id in $locale: the same as common.appName', async ({ tenant, locale }) => {
    context[CONTEXT] = { env: { [Symbol.for('aun.tenant')]: tenant.id } };
    const name = getTranslations(locale).common.appName;
    expect(name).toBe(brandName(tenant.brand, locale));
    expect(await titleOf(locale)).toEqual({ default: name, template: `%s | ${name}` });
  });

  it('a locale we do not have: the 404 page\'s title', async () => {
    expect(await titleOf('fr')).toEqual({ absolute: 'Page not found | Al Ummah Now' });
  });
});
