import { render, screen } from '@testing-library/react';
import { AR_TRANSLATIONS, EN_TRANSLATIONS } from '@al-ummah/shared-types';
import { ShortSourceAttribution, shortSourceHref } from '../ShortSourceAttribution';

let mockLang: 'en' | 'ar' = 'en';
jest.mock('@/hooks/useLanguage', () => ({ useLanguage: () => ({ t: mockLang === 'ar' ? AR_TRANSLATIONS : EN_TRANSLATIONS, lang: mockLang }) }));

const source = { id: 'src 1', title: 'The full lecture', startSec: 754.9, endSec: 842 };

describe('ShortSourceAttribution', () => {
  beforeEach(() => {
    mockLang = 'en';
  });

  it('links to the full video at the start second', () => {
    render(<ShortSourceAttribution source={source} />);
    const link = screen.getByTestId('short-source-attribution');
    expect(link).toHaveAttribute('href', '/en/video/src%201?t=754');
    expect(link).toHaveTextContent('From The full lecture at 12:35');
    expect(link).toHaveAttribute('aria-label', 'Watch the full video The full lecture from 12:35');
  });

  it('is Arabic with Arabic digits on Arabic pages', () => {
    mockLang = 'ar';
    render(<ShortSourceAttribution source={source} />);
    const link = screen.getByTestId('short-source-attribution');
    expect(link).toHaveAttribute('href', '/ar/video/src%201?t=754');
    expect(link).toHaveTextContent('من The full lecture عند ١٢:٣٥');
  });

  it('renders nothing without a source', () => {
    const { container } = render(<ShortSourceAttribution source={undefined} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('builds the href', () => {
    expect(shortSourceHref('en', { id: 'a', startSec: -3 })).toBe('/en/video/a?t=0');
  });
});
