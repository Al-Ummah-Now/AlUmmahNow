import { render, screen, within } from '@testing-library/react';
import type { PublicDownloadsResponse } from '@al-ummah/shared-types';
import { AppsDownloadPage } from '../AppsDownloadPage';

const SHA = 'c'.repeat(64);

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
      sha256: SHA,
      url: 'https://github.com/Al-Ummah-Now/AlUmmahNowDesktop/releases/download/v0.1.0-preview.1/viewer.msi',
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
      sha256: SHA,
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
      sha256: SHA,
      url: 'https://github.com/Al-Ummah-Now/AlUmmahNowAndroid/releases/download/v2026.11.11/app.apk',
      channel: 'stable',
      prerelease: false,
      osSigned: true,
    },
  ],
};

describe('AppsDownloadPage', () => {
  it('shows channel badge only when pre-release, and unsigned warning only for unsigned files', () => {
    render(<AppsDownloadPage locale="en" downloads={DOWNLOADS} />);

    // Desktop 0.1.0-preview.1 has Preview badge + Windows unknown publisher help
    expect(screen.getByTestId('download-channel-viewer-windows-msi')).toHaveTextContent('Preview');
    expect(screen.getByTestId('download-unsigned-viewer-windows-msi')).toHaveTextContent('unknown publisher');

    // Android 2026.11.11 stable has NO Preview badge and NO unsigned help
    expect(screen.queryByTestId('download-channel-viewer-android-apk')).not.toBeInTheDocument();
    expect(screen.queryByTestId('download-unsigned-viewer-android-apk')).not.toBeInTheDocument();

    // Linux deb signed -> no unsigned warning
    expect(screen.queryByTestId('download-unsigned-studio-linux-deb')).not.toBeInTheDocument();

    // Unique anchors per section (#desktop-studio, etc.)
    expect(screen.getByTestId('apps-card-desktop-studio')).toHaveAttribute('id', 'desktop-studio');

    // Responsive mobile vs desktop ordering & mentions present
    expect(screen.getByTestId('apps-phone-mention')).toBeInTheDocument();
    expect(screen.getByTestId('apps-desktop-mention')).toBeInTheDocument();
    expect(screen.getByTestId('apps-section-mobile').className).toContain('order-1 md:order-2');
    expect(screen.getByTestId('apps-section-desktop').className).toContain('order-2 md:order-1');
  });

  it('shows only the desktop callout without promising mobile downloads when mobile is empty', () => {
    render(<AppsDownloadPage locale="en" downloads={{ ...DOWNLOADS, files: [DOWNLOADS.files[0], DOWNLOADS.files[1]] }} />);
    expect(screen.queryByTestId('apps-phone-mention')).not.toBeInTheDocument();
    expect(screen.getByTestId('apps-desktop-mention')).toHaveTextContent('Download the desktop apps below.');
    expect(screen.getByTestId('apps-desktop-mention').textContent).not.toContain('mobile apps');
  });

  it('keeps version strings verbatim in ar (no ٠–٩), translates universal, and preserves ٠–٩ for dates/sizes', () => {
    render(<AppsDownloadPage locale="ar" downloads={DOWNLOADS} />);
    const main = screen.getByTestId('apps-download-page');
    expect(main).toHaveAttribute('dir', 'rtl');

    const winRow = screen.getByTestId('download-row-viewer-windows-msi');
    const bdi = winRow.querySelector('bdi[dir="ltr"]');
    expect(bdi).not.toBeNull();
    expect(winRow).toHaveTextContent('0.1.0-preview.1');
    expect(winRow.textContent).not.toContain('٠.١.٠-preview.١');
    expect(within(winRow).getByText(/، /)).toBeInTheDocument();
    expect(winRow.textContent).toMatch(/[٠-٩]+/);
    expect(screen.getByTestId('download-unsigned-viewer-windows-msi')).toHaveTextContent('ناشر غير معروف');

    const apkRow = screen.getByTestId('download-row-viewer-android-apk');
    expect(apkRow).toHaveTextContent('2026.11.11');
    expect(apkRow.textContent).not.toContain('٢٠٢٦.١١.١١');
    expect(apkRow).toHaveTextContent('شامل');
    expect(apkRow.textContent?.toLowerCase()).not.toContain('universal');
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
          sha256: SHA,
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
          sha256: SHA,
          url: 'https://github.com/Al-Ummah-Now/AlUmmahNowDesktop/releases/download/v1.0.0/viewer.msi',
          channel: 'stable',
          prerelease: false,
          osSigned: false,
        },
      ],
    };
    render(<AppsDownloadPage locale="en" downloads={withPrerelease2026} />);
    expect(screen.getByTestId('download-channel-studio-macos-dmg')).toHaveTextContent('Preview');
    expect(screen.queryByTestId('download-unsigned-studio-macos-dmg')).not.toBeInTheDocument();

    // Unsigned stable build gets unknown publisher help text, NEVER Preview badge
    expect(screen.queryByTestId('download-channel-viewer-windows-msi')).not.toBeInTheDocument();
    expect(screen.getByTestId('download-unsigned-viewer-windows-msi')).toBeInTheDocument();
  });
});
