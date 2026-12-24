import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { render, screen } from '@testing-library/react';
import VideoCardLTR from '../index';
import VideoCardRTL from '../rtl/index';
import type { VideoObject } from '@al-ummah/shared-types';

let mockLang: 'en' | 'ar' = 'en';
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({
    t: mockLang === 'ar'
      ? jest.requireActual('@/lib/i18n/translations/ar').AR_TRANSLATIONS
      : jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS,
    lang: mockLang,
    locale: mockLang,
    dir: mockLang === 'ar' ? 'rtl' : 'ltr',
    isRTL: mockLang === 'ar',
  }),
}));
jest.mock('@/components/AuthProvider/authContext', () => ({
  useAuth: () => ({ user: null }),
}));
jest.mock('@/components/common/AppLink', () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

const sampleVideo = (overrides: Partial<VideoObject> = {}): VideoObject => ({
  id: 'v-tafsir-1',
  title: 'Tafsir Surah Taha (33) Verses 94 - 96',
  titleLocalized: {
    en: 'Tafsir Surah Taha (33) Verses 94 - 96',
    ar: 'تفسير سورة طه (33) الآيات : 94 - 96',
  },
  channelId: 'ch-1',
  channel: 'Dr. Osama Abu Bakr',
  channelName: 'Dr. Osama Abu Bakr',
  channelNameLocalized: {
    en: 'Dr. Osama Abu Bakr',
    ar: 'الدكتور أسامة أبو بكر',
  },
  thumbnailUrl: 'https://cdn.example/tafsir.jpg',
  views: 0,
  dateCreated: '2026-11-29T10:00:00.000Z',
  width: 1920,
  height: 1080,
  duration: 1845,
  ...overrides,
} as unknown as VideoObject);

describe('video card menu placement and accessibility', () => {
  it.each([
    { name: 'LTR (English)', lang: 'en' as const, Card: VideoCardLTR, expectedLabel: 'More actions for Tafsir Surah Taha (33) Verses 94 - 96' },
    { name: 'RTL (Arabic)', lang: 'ar' as const, Card: VideoCardRTL, expectedLabel: 'مزيد من الإجراءات لـ تفسير سورة طه (33) الآيات : 94 - 96' },
  ])('$name places the 40px menu button outside the link, top-aligned with the info block and focusable', ({ lang, Card, expectedLabel }) => {
    mockLang = lang;
    render(<Card {...sampleVideo()} />);

    const link = screen.getByTestId('video-card');
    const button = screen.getByTestId('video-card-menu');
    const menuWrap = button.closest('.video-card-menu');

    // Never nest an interactive button inside <a>, while keeping it inside the card wrapper
    expect(button.tagName).toBe('BUTTON');
    expect(button.closest('a')).toBeNull();
    expect(link.contains(button)).toBe(false);
    expect(link.parentElement?.contains(button)).toBe(true);

    // Accessible name
    expect(button).toHaveAccessibleName(expectedLabel);

    // Hit target >= 40px and visible focus ring (not suppressed with focus:outline-none)
    expect(button.className).toContain('h-10');
    expect(button.className).toContain('w-10');
    expect(button.className).not.toContain('focus:outline-none');
    expect(button.className).toContain('focus-visible:outline');

    // Top-aligned with the info block (not anchored to bottom-2)
    expect(menuWrap).not.toBeNull();
    expect(menuWrap?.className).not.toContain('bottom-2');
    expect(menuWrap?.className).toContain('end-1.5');
    // just below the 16:9 thumbnail: 56.25% of the card's width (the wrap is a size container)
    expect(menuWrap?.className).toContain('top-[calc(var(--vc-thumb-h,56.25cqw)+10px)]');
    expect(link.parentElement?.className).toContain('[container-type:inline-size]');
  });

  it('keeps the thumbnail as the first child of .video-card even when processing or failed', () => {
    mockLang = 'ar';
    const { rerender } = render(<VideoCardRTL {...sampleVideo({ uploadStatus: 'processing' })} />);
    const link = screen.getByTestId('video-card');
    expect(link.firstElementChild).toHaveClass('aspect-video');
    expect(link.firstElementChild?.contains(screen.getByTestId('video-card-processing'))).toBe(true);

    rerender(<VideoCardRTL {...sampleVideo({ uploadStatus: 'failed' })} />);
    expect(link.firstElementChild).toHaveClass('aspect-video');
    expect(link.firstElementChild?.contains(screen.getByTestId('video-card-processing'))).toBe(true);
  });

  it('pins the logical info clearance, focus ring, min hit target and Shorts thumbnail height in theme CSS', () => {
    const systemCss = fs.readFileSync(path.join(process.cwd(), 'src/theme/system.css'), 'utf8');
    const pagesCss = fs.readFileSync(path.join(process.cwd(), 'src/theme/pages.css'), 'utf8');

    expect(systemCss).toContain('.video-card>div:last-child{padding-block:10px 4px;padding-inline:2px 44px}');
    expect(systemCss).toContain('button[data-testid=video-card-menu]{min-width:40px;min-height:40px}');
    expect(systemCss).toContain('button[data-testid=video-card-menu]:focus-visible{outline:2px solid var(--fanous-color-focus-ring);outline-offset:2px}');
    expect(systemCss).toContain('[data-shorts-grid] .video-card-wrap{container-type:inline-size;--vc-thumb-h:calc((100cqw - 18px) * 16 / 9)}');
    expect(pagesCss).toContain('section[data-section=shorts] .video-card-wrap{container-type:inline-size;--vc-thumb-h:calc((100cqw - 18px) * 16 / 9)}');
  });

  it('keeps every card the same height whatever the title, and fills the first line of a long one', () => {
    const systemCss = fs.readFileSync(path.join(process.cwd(), 'src/theme/system.css'), 'utf8');
    // The title clips at its own box: taller than its two lines, it would show the top of a third
    expect(systemCss).toContain('.video-card h3{min-height:2lh;margin-block-end:calc(3.3em - 2lh)}.video-card p{min-height:1.25rem}.video-card-wrap,.video-card{height:100%}');
    // Balance split a two-line title into halves and left the rest of the card's width empty
    expect(systemCss).not.toMatch(/\.video-card :is\([^)]*h3[^)]*\)[^{]*\{text-wrap:balance\}/);

    mockLang = 'ar';
    render(<VideoCardRTL {...sampleVideo({ title: 'تلاوة بداية سورة فاطر | أحمد السيد', titleLocalized: undefined })} />);
    // The last two words stay together, so the second line is never one word alone
    expect(screen.getByRole('heading', { level: 3 }).textContent).toContain('أحمد\u00a0السيد');
  });
});
