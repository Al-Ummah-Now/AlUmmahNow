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

    // Responsive mobile vs desktop ordering & mentions present
    expect(screen.getByTestId('apps-phone-mention')).toBeInTheDocument();
    expect(screen.getByTestId('apps-desktop-mention')).toBeInTheDocument();
    expect(screen.getByTestId('apps-section-mobile').className).toContain('order-1 md:order-2');
    expect(screen.getByTestId('apps-section-desktop').className).toContain('order-2 md:order-1');
  });

  it('uses Arabic digits ٠–٩ and Arabic comma separator in ar locale', () => {
    render(<AppsDownloadPage locale="ar" downloads={DOWNLOADS} />);
    const main = screen.getByTestId('apps-download-page');
    expect(main).toHaveAttribute('dir', 'rtl');
    const winRow = screen.getByTestId('download-row-viewer-windows-msi');
    expect(within(winRow).getByText(/٠\.١\.٠-preview\.١/)).toBeInTheDocument();
    expect(within(winRow).getByText(/، /)).toBeInTheDocument();
    expect(screen.getByTestId('download-unsigned-viewer-windows-msi')).toHaveTextContent('ناشر غير معروف');
  });
});
