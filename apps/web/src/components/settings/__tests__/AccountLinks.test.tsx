import { render, screen } from '@testing-library/react';
import { AccountLinks } from '../AccountLinks';

let mockLang: 'en' | 'ar' = 'en';
let mockUrls = { profile: 'https://profile.auth.example.test', auth: 'https://auth.example.test' };
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ t: jest.requireActual('@/lib/i18n/utils/getTranslations').getTranslations(mockLang), lang: mockLang }),
}));
jest.mock('@/lib/runtime-config', () => ({ getAuthProfileUrl: () => mockUrls.profile, getAuthUrl: () => mockUrls.auth }));

beforeEach(() => {
  mockLang = 'en';
  mockUrls = { profile: 'https://profile.auth.example.test', auth: 'https://auth.example.test' };
});

describe('AccountLinks', () => {
  it('names each page and says it opens in a new tab', () => {
    render(<AccountLinks connectedApps />);
    expect(screen.getByRole('region', { name: 'Sign-in and security' })).toBeInTheDocument();
    const links = screen.getAllByRole('link');
    expect(links).toHaveLength(5);
    for (const link of links) {
      expect(link).toHaveAccessibleName(expect.stringContaining('Opens in a new tab'));
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    }
    expect(screen.getByRole('link', { name: /^Sessions and devices/ })).toHaveAttribute('href', 'https://auth.example.test/settings/sessions?lang=en');
  });

  it('keeps the Arabic page in Arabic', () => {
    mockLang = 'ar';
    render(<AccountLinks connectedApps={false} />);
    expect(screen.getByRole('region', { name: 'تسجيل الدخول والأمان' })).toBeInTheDocument();
    const links = screen.getAllByRole('link');
    expect(links).toHaveLength(4);
    for (const link of links) expect(link.getAttribute('href')).toContain('lang=ar');
  });

  it('is not shown without an account app', () => {
    mockUrls = { profile: '', auth: '' };
    const { container } = render(<AccountLinks connectedApps />);
    expect(container).toBeEmptyDOMElement();
  });
});
