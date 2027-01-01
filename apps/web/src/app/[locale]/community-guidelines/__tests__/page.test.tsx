/**
 * @jest-environment node
 *
 * The guidelines page as the server sends it: a section an admin hid is not in the HTML, in either language.
 */
import { renderToString } from 'react-dom/server';
import { COMMUNITY_GUIDELINES_AR, COMMUNITY_GUIDELINES_EN, COMMUNITY_GUIDELINES_SECTIONS } from '@al-ummah/shared-types';
import { getHiddenGuidelinesSections } from '@/lib/community-guidelines/hidden-sections';
import CommunityGuidelinesRoute from '../page';

let mockLang: 'en' | 'ar' = 'en';
jest.mock('@/lib/community-guidelines/hidden-sections', () => ({ getHiddenGuidelinesSections: jest.fn() }));
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({
    t: mockLang === 'ar'
      ? jest.requireActual('@/lib/i18n/translations/ar').AR_TRANSLATIONS
      : jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS,
    lang: mockLang,
    isRTL: mockLang === 'ar',
  }),
}));

const shown = (html: string) => [...html.matchAll(/data-testid="guidelines-([a-z]+)"/g)].map((m) => m[1]);
async function html(hidden: string[]) {
  (getHiddenGuidelinesSections as jest.Mock).mockResolvedValue(hidden);
  return renderToString(await CommunityGuidelinesRoute());
}

describe.each([['en', COMMUNITY_GUIDELINES_EN], ['ar', COMMUNITY_GUIDELINES_AR]] as const)('community guidelines from the server (%s)', (lang, text) => {
  beforeEach(() => {
    mockLang = lang;
  });

  it('has every section when none is hidden', async () => {
    expect(shown(await html([]))).toEqual([...COMMUNITY_GUIDELINES_SECTIONS]);
  });

  it('leaves out each hidden section: no box, no heading, no text', async () => {
    for (const section of COMMUNITY_GUIDELINES_SECTIONS) {
      const out = await html([section]);
      expect(shown(out)).toEqual(COMMUNITY_GUIDELINES_SECTIONS.filter((s) => s !== section));
      expect(out).not.toContain(`guidelines-${section}`);
      expect(out).not.toContain(`>${text.sections[section].heading}<`);
      expect(out.match(/<section/g)).toHaveLength(6);
    }
  });

  it('keeps the title when all are hidden', async () => {
    const out = await html([...COMMUNITY_GUIDELINES_SECTIONS]);
    expect(shown(out)).toEqual([]);
    expect(out).toContain(text.title);
  });
});
