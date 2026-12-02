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
import { metaSeparator } from '@/lib/i18n/meta-separator';

export type AppLocale = 'en' | 'ar';

export interface AppsCopy {
  title: string;
  navLabel: string;
  lead: string;
  phoneCalloutTitle: string;
  phoneCalloutBody: string;
  desktopCalloutTitle: string;
  desktopCalloutBody: string;
  desktopSection: string;
  mobileSection: string;
  otherSection: string;
  downloadAction: string;
  versionLabel: string;
  releasedLabel: string;
  sizeLabel: string;
  checksumLabel: string;
  channelLabels: Record<'stable' | 'preview' | 'beta', string>;
  unsignedWindows: string;
  unsignedMacos: string;
  unsignedOther: string;
  unavailableTitle: string;
  unavailableBody: string;
  emptyTitle: string;
  emptyBody: string;
  appNames: Record<PublicDownloadApp, { name: string; description: string }>;
  platformNames: Record<PublicDownloadPlatform, string>;
  archNames: Record<string, string>;
  kindNames: Record<string, string>;
  studioTitle: string;
  studioDesktopLine: string;
  studioMobileLine: string;
  studioCta: string;
}

export const APPS_COPY: Record<AppLocale, AppsCopy> = {
  en: {
    title: 'Apps',
    navLabel: 'Apps',
    lead: 'Install Al Ummah Now on desktop computers and mobile devices.',
    phoneCalloutTitle: 'On your phone',
    phoneCalloutBody: 'Download the mobile apps below, or check the desktop installers further down.',
    desktopCalloutTitle: 'For your computer',
    desktopCalloutBody: 'Download the desktop apps below, or scroll to see mobile apps.',
    desktopSection: 'Desktop apps',
    mobileSection: 'Mobile apps',
    otherSection: 'TV & other devices',
    downloadAction: 'Download',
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
    unavailableTitle: 'Downloads could not be loaded',
    unavailableBody: 'Please try again in a moment.',
    emptyTitle: 'No installers are published here yet',
    emptyBody: 'Check back soon for the next published build.',
    appNames: {
      viewer: {
        name: 'Al Ummah Now',
        description: 'Watch channels, follow series, and read synchronized captions and Quran verses.',
      },
      studio: {
        name: 'Al Ummah Now Studio',
        description: 'Upload videos, check transcripts, and manage your channel from an app.',
      },
      tools: {
        name: 'Al Ummah Now Tools',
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
    studioTitle: 'Al Ummah Now Studio apps',
    studioDesktopLine: 'Upload videos and manage your channel with the desktop Studio app.',
    studioMobileLine: 'Manage your channel from your phone with the Al Ummah Now Studio mobile app.',
    studioCta: 'Download Studio apps',
  },
  ar: {
    title: 'التطبيقات',
    navLabel: 'التطبيقات',
    lead: 'نزّل تطبيقات الأمة الآن على أجهزة الحاسوب والجوّال.',
    phoneCalloutTitle: 'على هاتفك',
    phoneCalloutBody: 'نزّل تطبيقات الجوّال أدناه، أو اطّلع على تطبيقات سطح المكتب في الأسفل.',
    desktopCalloutTitle: 'لجهاز الحاسوب',
    desktopCalloutBody: 'نزّل تطبيقات سطح المكتب أدناه، أو تصفّح تطبيقات الجوّال.',
    desktopSection: 'تطبيقات سطح المكتب',
    mobileSection: 'تطبيقات الجوّال',
    otherSection: 'التلفاز والأجهزة الأخرى',
    downloadAction: 'تنزيل',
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
    unavailableTitle: 'تعذّر تحميل روابط التنزيل',
    unavailableBody: 'حاول مرة أخرى بعد قليل.',
    emptyTitle: 'لا توجد ملفات منشورة هنا بعد',
    emptyBody: 'عد لاحقًا للاطّلاع على الإصدارات المنشورة.',
    appNames: {
      viewer: {
        name: 'الأمة الآن',
        description: 'شاهد القنوات وتابع السلاسل واقرأ الترجمات النصية والآيات القرآنية.',
      },
      studio: {
        name: 'استوديو الأمة الآن',
        description: 'ارفع المرئيات وراجع النصوص وأدِر قناتك عبر التطبيق.',
      },
      tools: {
        name: 'أدوات الأمة الآن',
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
    studioTitle: 'تطبيقات استوديو الأمة الآن',
    studioDesktopLine: 'ارفع المرئيات وأدِر قناتك عبر تطبيق استوديو الأمة الآن لسطح المكتب.',
    studioMobileLine: 'أدِر قناتك من هاتفك عبر تطبيق استوديو الأمة الآن للجوّال.',
    studioCta: 'تنزيل تطبيقات الاستوديو',
  },
};

export function isDesktopPlatform(platform: PublicDownloadPlatform): boolean {
  return (DOWNLOAD_DESKTOP_PLATFORMS as readonly string[]).includes(platform);
}

export function isMobilePlatform(platform: PublicDownloadPlatform): boolean {
  return (DOWNLOAD_MOBILE_PLATFORMS as readonly string[]).includes(platform);
}

export function studioTargetAvailability(downloads: PublicDownloadsResponse | null): {
  desktop: boolean;
  mobile: boolean;
} {
  if (!downloads) return { desktop: false, mobile: false };
  const studioFiles = downloads.files.filter((f) => f.app === 'studio');
  return {
    desktop: studioFiles.some((f) => isDesktopPlatform(f.platform)),
    mobile: studioFiles.some((f) => isMobilePlatform(f.platform)),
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
