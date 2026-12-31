/**
 * Bilingual copy & formatters for the Apps download page and Studio app links
 * (owner decisions 2026-12-02). Uses shared locale-format helpers so Arabic digits
 * are always ٠–٩ and separators always use «،».
 */
import {
  DOWNLOAD_DESKTOP_PLATFORMS,
  DOWNLOAD_MOBILE_PLATFORMS,
  dateTimeFormat,
  localizeDigits,
  numberFormat,
  resolveDownloadChannel,
  type PublicDownloadApp,
  type PublicDownloadFile,
  type PublicDownloadPlatform,
  type PublicDownloadsResponse,
} from '@al-ummah/shared-types';
import type { AppStoreId, StoreListing } from '@al-ummah/tenancy';
import { metaSeparator } from '@/lib/i18n/meta-separator';
import { brandedCopy } from '@/lib/brand';

export type AppLocale = 'en' | 'ar';

export interface AppsCopy {
  title: string;
  navLabel: string;
  lead: string;
  /** When none of the apps is for a desktop computer */
  leadMobile: string;
  desktopSection: string;
  mobileSection: string;
  desktopInstallers: string;
  otherPlatforms: string;
  moreOptions: string;
  downloadFor: (platform: PublicDownloadPlatform) => string;
  notAvailableFor: (platform: PublicDownloadPlatform) => string;
  downloadAction: string;
  copyAction: string;
  copiedLabel: string;
  versionLabel: string;
  releasedLabel: string;
  sizeLabel: string;
  checksumLabel: string;
  channelLabels: Record<'stable' | 'preview' | 'beta', string>;
  unsignedWindows: string;
  unsignedMacos: string;
  unsignedOther: string;
  appNames: Record<PublicDownloadApp, { name: string; description: string }>;
  platformNames: Record<PublicDownloadPlatform, string>;
  archNames: Record<string, string>;
  kindNames: Record<string, string>;
  /** Names of the store badges (they replace the picture for a screen reader): the badge's own words */
  storeBadges: Record<AppStoreId, string>;
  studioTitle: string;
  studioDesktopLine: string;
  studioMobileLine: string;
  studioCta: string;
}

export const APPS_COPY: Record<AppLocale, AppsCopy> = brandedCopy({
  en: {
    title: 'Apps',
    navLabel: 'Apps',
    lead: 'Install {brand} on desktop computers and mobile devices.',
    leadMobile: 'Install {brand} on your phone or tablet.',
    desktopSection: 'Desktop apps',
    mobileSection: 'Mobile apps',
    desktopInstallers: 'On desktop',
    otherPlatforms: 'Other platforms',
    moreOptions: 'More options',
    downloadFor: (platform) => `Download for ${APPS_COPY.en.platformNames[platform] ?? platform}`,
    notAvailableFor: (platform) => `Not available for ${APPS_COPY.en.platformNames[platform] ?? platform} yet`,
    downloadAction: 'Download',
    copyAction: 'Copy',
    copiedLabel: 'Copied',
    versionLabel: 'Version',
    releasedLabel: 'Released',
    sizeLabel: 'Size',
    checksumLabel: 'SHA-256 checksum',
    channelLabels: {
      stable: 'Stable',
      preview: 'Preview',
      beta: 'Beta',
    },
    unsignedWindows: 'Windows may warn that the installer is from an unknown publisher.',
    unsignedMacos: 'macOS may ask you to allow opening an app from an unidentified developer.',
    unsignedOther: 'This build is not signed with an OS publisher certificate.',
    appNames: {
      viewer: {
        name: '{brand}',
        description: 'Watch channels, follow series, and read synchronized captions and Quran verses.',
      },
      studio: {
        name: '{brand} Studio',
        description: 'Upload videos, check transcripts, and manage your channel from an app.',
      },
      tools: {
        name: '{brand} Tools',
        description: 'Prepare subtitles, timestamps, and media packages offline.',
      },
    },
    platformNames: {
      windows: 'Windows',
      macos: 'Mac',
      linux: 'Linux',
      android: 'Android',
      ios: 'iPhone',
      ipados: 'iPad',
      tvos: 'Apple TV',
      androidtv: 'Android TV',
      firetv: 'Fire TV',
      tizen: 'Samsung TV',
      webos: 'LG TV',
    },
    archNames: {
      universal: 'Universal',
      x64: 'x64',
      arm64: 'ARM64',
    },
    kindNames: {
      msi: 'MSI installer',
      msix: 'MSIX package',
      zip: 'ZIP archive',
      deb: 'DEB package',
      flatpak: 'Flatpak',
      dmg: 'DMG image',
      pkg: 'PKG installer',
      exe: 'Installer',
      tar: 'TAR archive',
      apk: 'APK package',
    },
    storeBadges: { googlePlay: 'Get it on Google Play', appStore: 'Download on the App Store' },
    studioTitle: '{brand} Studio apps',
    studioDesktopLine: 'Upload videos and manage your channel with the desktop Studio app.',
    studioMobileLine: 'Manage your channel from your phone with the {brand} Studio mobile app.',
    studioCta: 'Download Studio apps',
  },
  ar: {
    title: 'التطبيقات',
    navLabel: 'التطبيقات',
    lead: 'نزّل تطبيقات {brand} على أجهزة الحاسوب والجوّال.',
    leadMobile: 'نزّل تطبيق {brand} على هاتفك أو جهازك اللوحي.',
    desktopSection: 'تطبيقات سطح المكتب',
    mobileSection: 'تطبيقات الجوّال',
    desktopInstallers: 'على الحاسوب',
    otherPlatforms: 'منصات أخرى',
    moreOptions: 'خيارات إضافية',
    downloadFor: (platform) => {
      const direct: Partial<Record<PublicDownloadPlatform, string>> = {
        windows: 'تنزيل لويندوز',
        macos: 'تنزيل لماك',
        linux: 'تنزيل للينكس',
        android: 'تنزيل لأندرويد',
        ios: 'تنزيل لآيفون',
        ipados: 'تنزيل لآيباد',
      };
      return direct[platform] ?? `تنزيل على ${APPS_COPY.ar.platformNames[platform] ?? platform}`;
    },
    notAvailableFor: (platform) => {
      const direct: Partial<Record<PublicDownloadPlatform, string>> = {
        windows: 'غير متاح لويندوز بعد',
        macos: 'غير متاح لماك بعد',
        linux: 'غير متاح للينكس بعد',
        android: 'غير متاح لأندرويد بعد',
        ios: 'غير متاح لآيفون بعد',
        ipados: 'غير متاح لآيباد بعد',
      };
      return direct[platform] ?? `غير متاح على ${APPS_COPY.ar.platformNames[platform] ?? platform} بعد`;
    },
    downloadAction: 'تنزيل',
    copyAction: 'نسخ',
    copiedLabel: 'تم النسخ',
    versionLabel: 'الإصدار',
    releasedLabel: 'تاريخ النشر',
    sizeLabel: 'الحجم',
    checksumLabel: 'بصمة SHA-256',
    channelLabels: {
      stable: 'مستقر',
      preview: 'معاينة',
      beta: 'تجريبي',
    },
    unsignedWindows: 'قد يحذّر نظام ويندوز من أن المثبّت من ناشر غير معروف.',
    unsignedMacos: 'قد يطلب نظام ماك السماح بفتح تطبيق من مطوّر غير معرّف.',
    unsignedOther: 'هذا الملف غير موقَّع بشهادة ناشر للنظام.',
    appNames: {
      viewer: {
        name: '{brand}',
        description: 'شاهد القنوات وتابع السلاسل واقرأ الترجمات النصية والآيات القرآنية.',
      },
      studio: {
        name: 'استوديو {brand}',
        description: 'ارفع المرئيات وراجع النصوص وأدِر قناتك عبر التطبيق.',
      },
      tools: {
        name: 'أدوات {brand}',
        description: 'هيّئ ملفات الترجمة والطوابع الزمنية وحزم الوسائط دون اتصال.',
      },
    },
    platformNames: {
      windows: 'ويندوز',
      macos: 'ماك',
      linux: 'لينكس',
      android: 'أندرويد',
      ios: 'آيفون',
      ipados: 'آيباد',
      tvos: 'آبل تي في',
      androidtv: 'أندرويد تي في',
      firetv: 'فاير تي في',
      tizen: 'تلفاز سامسونج',
      webos: 'تلفاز إل جي',
    },
    archNames: {
      universal: 'شامل',
      x64: 'x64',
      arm64: 'arm64',
    },
    kindNames: {
      msi: 'مثبّت MSI',
      msix: 'حزمة MSIX',
      zip: 'ملف مضغوط ZIP',
      deb: 'حزمة DEB',
      flatpak: 'حزمة Flatpak',
      dmg: 'صورة DMG',
      pkg: 'مثبّت PKG',
      exe: 'مثبّت EXE',
      tar: 'ملف مضغوط TAR',
      apk: 'حزمة APK',
    },
    storeBadges: { googlePlay: 'احصل عليه من Google Play', appStore: 'نزّله من App Store' },
    studioTitle: 'تطبيقات استوديو {brand}',
    studioDesktopLine: 'ارفع المرئيات وأدِر قناتك عبر تطبيق استوديو {brand} لسطح المكتب.',
    studioMobileLine: 'أدِر قناتك من هاتفك عبر تطبيق استوديو {brand} للجوّال.',
    studioCta: 'تنزيل تطبيقات الاستوديو',
  },
});

export function isDesktopPlatform(platform: PublicDownloadPlatform): boolean {
  return (DOWNLOAD_DESKTOP_PLATFORMS as readonly string[]).includes(platform);
}

export function isMobilePlatform(platform: PublicDownloadPlatform): boolean {
  return (DOWNLOAD_MOBILE_PLATFORMS as readonly string[]).includes(platform);
}

export function studioTargetAvailability(
  downloads: PublicDownloadsResponse | null,
  stores: readonly StoreListing[] = [],
): {
  desktop: boolean;
  mobile: boolean;
} {
  const studioFiles = downloads?.files.filter((f) => f.app === 'studio') ?? [];
  return {
    desktop: studioFiles.some((f) => isDesktopPlatform(f.platform)),
    mobile: studioFiles.some((f) => isMobilePlatform(f.platform)) || stores.some((s) => s.app === 'studio'),
  };
}

/** Version/build IDs always stay verbatim (0-9) inside <bdi dir="ltr">, never localized. */
export function formatDownloadVersion(version: string, _locale?: AppLocale): string {
  return version;
}

export function formatArchLabel(arch: string, locale: AppLocale): { text: string; ltr: boolean } {
  const translated = APPS_COPY[locale].archNames[arch] ?? arch;
  const ltr = /^[A-Za-z0-9._-]+$/.test(translated);
  return { text: translated, ltr };
}

export function formatDownloadDate(iso: string, locale: AppLocale): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return localizeDigits(locale, iso);
  return dateTimeFormat(locale, { dateStyle: 'medium' }).format(d);
}

export function formatDownloadSize(bytes: number, locale: AppLocale): string {
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) {
    const formatted = numberFormat(locale, { maximumFractionDigits: 1 }).format(mb);
    return locale === 'ar' ? `${formatted}\u00a0م.ب` : `${formatted} MB`;
  }
  const kb = Math.max(1, Math.round(bytes / 1024));
  const formatted = numberFormat(locale, { maximumFractionDigits: 0 }).format(kb);
  return locale === 'ar' ? `${formatted}\u00a0ك.ب` : `${formatted} KB`;
}

export function formatDownloadMeta(parts: string[], locale: AppLocale): string {
  return parts.filter(Boolean).join(metaSeparator(locale, '·'));
}

export function channelBadgeText(file: PublicDownloadFile, locale: AppLocale): string | null {
  const resolved = resolveDownloadChannel(file.channel, file.version, file.prerelease);
  if (!resolved.prerelease && resolved.channel === 'stable') return null;
  return APPS_COPY[locale].channelLabels[resolved.labelKey];
}

export function unsignedWarningText(file: PublicDownloadFile, locale: AppLocale): string | null {
  if (file.osSigned) return null;
  const copy = APPS_COPY[locale];
  if (file.platform === 'windows') return copy.unsignedWindows;
  if (file.platform === 'macos') return copy.unsignedMacos;
  return copy.unsignedOther;
}
