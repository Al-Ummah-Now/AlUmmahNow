import { fireEvent, render, screen, within } from '@testing-library/react';
import type { PublicDownloadsResponse } from '@al-ummah/shared-types';
import { AppsDownloadPage } from '../AppsDownloadPage';

const SHA_MSI = 'a'.repeat(64);
const SHA_ZIP = 'b'.repeat(64);
const SHA_DMG = 'c'.repeat(64);
const SHA_APK = 'd'.repeat(64);
const SHA_DEB = 'e'.repeat(64);

const DOWNLOADS: PublicDownloadsResponse = {
  updatedAt: '2026-12-02T12:00:00Z',
  files: [
    {
      app: 'viewer',
      platform: 'windows',
      arch: 'x64',
      version: '0.1.0-preview.1',
      date: '2026-12-01T10:00:00Z',
      size: 42_000_000,
      kind: 'msi',
      sha256: SHA_MSI,
      url: 'https://github.com/Al-Ummah-Now/AlUmmahNowDesktop/releases/download/v0.1.0-preview.1/viewer.msi',
      channel: 'stable',
      prerelease: true,
      osSigned: false,
    },
    {
      app: 'viewer',
      platform: 'windows',
      arch: 'x64',
      version: '0.1.0-preview.1',
      date: '2026-12-01T10:00:00Z',
      size: 44_000_000,
      kind: 'zip',
      sha256: SHA_ZIP,
      url: 'https://github.com/Al-Ummah-Now/AlUmmahNowDesktop/releases/download/v0.1.0-preview.1/viewer.zip',
      channel: 'stable',
      prerelease: true,
      osSigned: false,
    },
    {
      app: 'viewer',
      platform: 'macos',
      arch: 'universal',
      version: '0.1.0-preview.1',
      date: '2026-12-01T10:00:00Z',
      size: 48_000_000,
      kind: 'dmg',
      sha256: SHA_DMG,
      url: 'https://github.com/Al-Ummah-Now/AlUmmahNowDesktop/releases/download/v0.1.0-preview.1/viewer.dmg',
      channel: 'stable',
      prerelease: true,
      osSigned: false,
    },
    {
      app: 'studio',
      platform: 'linux',
      arch: 'x64',
      version: '0.1.0-preview.1',
      date: '2026-12-01T10:00:00Z',
      size: 31_000_000,
      kind: 'deb',
      sha256: SHA_DEB,
      url: 'https://github.com/Al-Ummah-Now/AlUmmahNowDesktop/releases/download/v0.1.0-preview.1/studio.deb',
      channel: 'stable',
      prerelease: true,
      osSigned: true,
    },
    {
      app: 'viewer',
      platform: 'android',
      arch: 'universal',
      version: '2026.11.11',
      date: '2026-11-11T12:00:00Z',
      size: 24_000_000,
      kind: 'apk',
      sha256: SHA_APK,
      url: 'https://github.com/Al-Ummah-Now/AlUmmahNowAndroid/releases/download/v2026.11.11/app.apk',
      channel: 'stable',
      prerelease: false,
      osSigned: true,
    },
  ],
};

describe('AppsDownloadPage', () => {
  it('shows OS-detected primary spotlight with inline icon, More options MSI-before-ZIP, and Other platforms switcher', () => {
    render(<AppsDownloadPage locale="en" downloads={DOWNLOADS} initialOs="windows" />);

    const desktopViewer = screen.getByTestId('apps-desktop-view-viewer');
    const cta = within(desktopViewer).getByTestId('desktop-cta-viewer');
    expect(cta).toHaveTextContent('Download for Windows');
    expect(cta).toHaveAttribute('href', DOWNLOADS.files[0]!.url);
    expect(cta.querySelector('svg')).not.toBeNull();

    // Preview pill + unknown publisher note on viewer Windows preview build
    expect(within(desktopViewer).getByTestId('desktop-channel-viewer')).toHaveTextContent('Preview');
    expect(within(desktopViewer).getByTestId('desktop-unsigned-viewer')).toHaveTextContent(
      'unknown publisher',
    );

    // More options keeps MSI before ZIP, carries SHA-256 with Copy action inside spotlight
    const items = within(desktopViewer).getAllByRole('listitem');
    expect(items[0]).toHaveTextContent('MSI installer');
    expect(items[0]).toHaveTextContent(SHA_MSI);
    expect(items[1]).toHaveTextContent('ZIP archive');
    expect(items[1]).toHaveTextContent(SHA_ZIP);

    const copyBtn = within(desktopViewer).getByTestId('desktop-copy-viewer-windows-msi');
    expect(copyBtn).toHaveTextContent('Copy');
    fireEvent.click(copyBtn);
    expect(copyBtn).toHaveTextContent('Copied');

    // Version uses body font with tabular-nums (not monospace) inside <bdi dir="ltr">
    const bdi = within(desktopViewer).getByTestId('desktop-meta-viewer').querySelector('bdi[dir="ltr"]');
    expect(bdi).not.toBeNull();
    expect(bdi?.className).toContain('tabular-nums');
    expect(bdi?.className).not.toContain('font-mono');

    // Switching Other platforms tab inside the spotlight updates primary CTA inline to Mac DMG
    const spotlight = within(desktopViewer).getByTestId('desktop-spotlight-viewer');
    const macTab = within(spotlight).getByTestId('desktop-tab-viewer-macos');
    expect(macTab.querySelector('svg')).not.toBeNull();
    fireEvent.click(macTab);
    expect(within(desktopViewer).getByTestId('desktop-cta-viewer')).toHaveTextContent(
      'Download for Mac',
    );
    expect(within(desktopViewer).getByTestId('desktop-unsigned-viewer')).toHaveTextContent(
      'unidentified developer',
    );

    // Studio only has Linux in DOWNLOADS; Windows visitor must NOT be offered Linux as primary
    const desktopStudio = screen.getByTestId('apps-desktop-view-studio');
    expect(within(desktopStudio).queryByTestId('desktop-cta-studio')).not.toBeInTheDocument();
    expect(within(desktopStudio).getByTestId('desktop-unavailable-studio')).toHaveTextContent(
      'Not available for Windows yet',
    );
    fireEvent.click(within(desktopStudio).getByTestId('desktop-tab-studio-linux'));
    expect(within(desktopStudio).getByTestId('desktop-cta-studio')).toHaveTextContent(
      'Download for Linux',
    );
    expect(within(desktopStudio).queryByTestId('desktop-unsigned-studio')).not.toBeInTheDocument();

    // Unique Studio anchor and responsive phone-first mobile ordering
    expect(desktopStudio).toHaveAttribute('id', 'desktop-studio');
    expect(screen.getByTestId('apps-section-viewer').className).toContain('order-1 md:order-none');
    expect(screen.getByTestId('apps-section-studio').className).toContain('order-2 md:order-none');
  });

  it('defaults spotlight directly to Mac when detected OS is macos and keeps unknown desktop fallback', () => {
    render(<AppsDownloadPage locale="en" downloads={DOWNLOADS} initialOs="macos" />);
    const desktopViewer = screen.getByTestId('apps-desktop-view-viewer');
    expect(within(desktopViewer).getByTestId('desktop-cta-viewer')).toHaveTextContent(
      'Download for Mac',
    );
    expect(within(desktopViewer).getByTestId('desktop-tab-viewer-windows')).toBeInTheDocument();

    // Studio has no Mac build -> shows unavailable note rather than promoting Linux
    const desktopStudio = screen.getByTestId('apps-desktop-view-studio');
    expect(within(desktopStudio).queryByTestId('desktop-cta-studio')).not.toBeInTheDocument();
    expect(within(desktopStudio).getByTestId('desktop-unavailable-studio')).toHaveTextContent(
      'Not available for Mac yet',
    );
  });

  it('overrides SSR macos to ipados after hydration when Macintosh UA has maxTouchPoints > 1', () => {
    const origUa = navigator.userAgent;
    const origTouch = navigator.maxTouchPoints;
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15',
      configurable: true,
    });
    Object.defineProperty(navigator, 'maxTouchPoints', { value: 5, configurable: true });
    try {
      render(<AppsDownloadPage locale="en" downloads={DOWNLOADS} initialOs="macos" />);
      const desktopViewer = screen.getByTestId('apps-desktop-view-viewer');
      expect(within(desktopViewer).queryByTestId('desktop-cta-viewer')).not.toBeInTheDocument();
      expect(within(desktopViewer).getByTestId('desktop-unavailable-viewer')).toHaveTextContent(
        'Not available for iPad yet',
      );
      expect(within(desktopViewer).getByTestId('desktop-tab-viewer-macos')).toBeInTheDocument();
      expect(within(desktopViewer).getByTestId('desktop-tab-viewer-windows')).toBeInTheDocument();

      const mobileViewer = screen.getByTestId('apps-mobile-view-viewer');
      expect(within(mobileViewer).queryByTestId('mobile-cta-viewer')).not.toBeInTheDocument();
      expect(within(mobileViewer).getByTestId('mobile-unavailable-viewer')).toHaveTextContent(
        'Not available for iPad yet',
      );
    } finally {
      Object.defineProperty(navigator, 'userAgent', { value: origUa, configurable: true });
      Object.defineProperty(navigator, 'maxTouchPoints', { value: origTouch, configurable: true });
    }
  });

  it('shows quiet iPhone unavailable line (en + ar) with no Android CTA when iOS build is absent', () => {
    const { rerender } = render(
      <AppsDownloadPage locale="en" downloads={DOWNLOADS} initialOs="ios" />,
    );
    const mobileViewer = screen.getByTestId('apps-mobile-view-viewer');
    expect(within(mobileViewer).queryByTestId('mobile-cta-viewer')).not.toBeInTheDocument();
    expect(within(mobileViewer).getByTestId('mobile-unavailable-viewer')).toHaveTextContent(
      'Not available for iPhone yet',
    );
    expect(within(mobileViewer).getByText('Android')).toBeInTheDocument();

    rerender(<AppsDownloadPage locale="ar" downloads={DOWNLOADS} initialOs="ios" />);
    expect(within(screen.getByTestId('apps-mobile-view-viewer')).getByTestId('mobile-unavailable-viewer')).toHaveTextContent(
      'غير متاح لآيفون بعد',
    );
  });

  it('treats ChromeOS (CrOS) and unknown OS as unknown and falls back cleanly without false Linux match', () => {
    const origUa = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
      configurable: true,
    });
    try {
      render(<AppsDownloadPage locale="en" downloads={DOWNLOADS} initialOs={null} />);
      const desktopViewer = screen.getByTestId('apps-desktop-view-viewer');
      // Unknown OS falls back to first desktop build (Windows) rather than misidentifying CrOS as Linux
      expect(within(desktopViewer).getByTestId('desktop-cta-viewer')).toHaveTextContent(
        'Download for Windows',
      );
      expect(within(screen.getByTestId('apps-mobile-view-viewer')).getByTestId('mobile-cta-viewer')).toHaveTextContent(
        'Download for Android',
      );
    } finally {
      Object.defineProperty(navigator, 'userAgent', { value: origUa, configurable: true });
    }
  });

  it('keeps mobile view Android-first without desktop preview badges or unsigned banners cluttering mobile CTA', () => {
    render(<AppsDownloadPage locale="en" downloads={DOWNLOADS} initialOs="android" />);
    const mobileViewer = screen.getByTestId('apps-mobile-view-viewer');
    expect(within(mobileViewer).getByTestId('mobile-cta-viewer')).toHaveTextContent(
      'Download for Android',
    );
    expect(within(mobileViewer).queryByTestId('mobile-channel-viewer')).not.toBeInTheDocument();
    expect(within(mobileViewer).queryByTestId('mobile-unsigned-viewer')).not.toBeInTheDocument();
    expect(within(mobileViewer).getByText('On desktop')).toBeInTheDocument();
  });

  it('keeps version strings verbatim in ar (no ٠–٩), translates universal, and uses «،»', () => {
    render(<AppsDownloadPage locale="ar" downloads={DOWNLOADS} initialOs="windows" />);
    const main = screen.getByTestId('apps-download-page');
    expect(main).toHaveAttribute('dir', 'rtl');

    const desktopViewer = screen.getByTestId('apps-desktop-view-viewer');
    expect(within(desktopViewer).getByTestId('desktop-cta-viewer')).toHaveTextContent(
      'تنزيل لويندوز',
    );

    const meta = within(desktopViewer).getByTestId('desktop-meta-viewer');
    const bdi = meta.querySelector('bdi[dir="ltr"]');
    expect(bdi).not.toBeNull();
    expect(meta).toHaveTextContent('0.1.0-preview.1');
    expect(meta.textContent).not.toContain('٠.١.٠-preview.١');
    expect(meta.textContent).toContain('،');
    expect(meta.textContent).toMatch(/[٠-٩]+/);
    expect(within(desktopViewer).getByTestId('desktop-unsigned-viewer')).toHaveTextContent(
      'ناشر غير معروف',
    );

    const mobileViewer = screen.getByTestId('apps-mobile-view-viewer');
    const mobileMeta = within(mobileViewer).getByTestId('mobile-meta-viewer');
    expect(mobileMeta).toHaveTextContent('2026.11.11');
    expect(mobileMeta.textContent).not.toContain('٢٠٢٦.١١.١١');
    const apkItem = within(mobileViewer).getByTestId('mobile-file-viewer-android-apk');
    expect(apkItem).toHaveTextContent('شامل');
    expect(apkItem.textContent?.toLowerCase()).not.toContain('universal');
  });

  it('gives GitHub pre-releases like Studio 2026.11.11 the Preview pill without inferring it from unsigned status', () => {
    const withPrerelease2026: PublicDownloadsResponse = {
      updatedAt: '2026-12-02T12:00:00Z',
      files: [
        {
          app: 'studio',
          platform: 'macos',
          arch: 'universal',
          version: '2026.11.11',
          date: '2026-11-11T12:00:00Z',
          size: 38_000_000,
          kind: 'dmg',
          sha256: SHA_DMG,
          url: 'https://github.com/Al-Ummah-Now/AlUmmahNowDesktop/releases/download/v2026.11.11/studio.dmg',
          channel: 'stable',
          prerelease: true,
          osSigned: true,
        },
        {
          app: 'viewer',
          platform: 'windows',
          arch: 'x64',
          version: '1.0.0',
          date: '2026-12-01T10:00:00Z',
          size: 40_000_000,
          kind: 'msi',
          sha256: SHA_MSI,
          url: 'https://github.com/Al-Ummah-Now/AlUmmahNowDesktop/releases/download/v1.0.0/viewer.msi',
          channel: 'stable',
          prerelease: false,
          osSigned: false,
        },
      ],
    };
    render(<AppsDownloadPage locale="en" downloads={withPrerelease2026} initialOs="windows" />);
    const desktopStudio = screen.getByTestId('apps-desktop-view-studio');
    fireEvent.click(within(desktopStudio).getByTestId('desktop-tab-studio-macos'));
    expect(within(desktopStudio).getByTestId('desktop-channel-studio')).toHaveTextContent('Preview');
    expect(within(desktopStudio).queryByTestId('desktop-unsigned-studio')).not.toBeInTheDocument();

    // Unsigned stable build gets unknown publisher help text, NEVER Preview badge
    const desktopViewer = screen.getByTestId('apps-desktop-view-viewer');
    expect(within(desktopViewer).queryByTestId('desktop-channel-viewer')).not.toBeInTheDocument();
    expect(within(desktopViewer).getByTestId('desktop-unsigned-viewer')).toBeInTheDocument();
  });
});
