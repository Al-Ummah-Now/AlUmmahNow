'use client';

/**
 * Public Apps download page for Al Ummah Now web (owner redesign 2026-12-02).
 * Desktop renders each app as a clean two-column row (title/description on start edge,
 * compact 420px download panel on end edge with "Other platforms" tucked under an inner
 * hairline divider). Phone (< md) preserves the mobile-first single-CTA stacked flow.
 * An app in a public store (lib/apps/stores.ts) shows the store's badge: the main action for a visitor whose system
 * that store serves, and under "Mobile apps" for everyone else.
 */
import { useEffect, useState } from 'react';
import {
  PUBLIC_DOWNLOAD_APPS,
  detectDownloadOs,
  groupDownloadArtifactsByPlatform,
  type PublicDownloadApp,
  type PublicDownloadFile,
  type PublicDownloadPlatform,
  type PublicDownloadsResponse,
} from '@al-ummah/shared-types';
import { metaSeparator } from '@/lib/i18n/meta-separator';
import {
  APPS_COPY,
  channelBadgeText,
  formatArchLabel,
  formatDownloadDate,
  formatDownloadMeta,
  formatDownloadSize,
  formatDownloadVersion,
  isDesktopPlatform,
  isMobilePlatform,
  unsignedWarningText,
  type AppLocale,
} from '@/lib/apps/copy';
import { isStoreFor, type StoreListing } from '@/lib/apps/stores';
import { MAIN_CONTENT_ID } from '@/components/SkipLinks';
import { OsIcon } from './OsIcon';
import { StoreBadge } from './StoreBadge';

type PlatformGroup = { platform: PublicDownloadPlatform; files: PublicDownloadFile[] };

function PrimaryMetaLine({
  file,
  locale,
  testIdPrefix,
}: {
  file: PublicDownloadFile;
  locale: AppLocale;
  testIdPrefix: string;
}) {
  const copy = APPS_COPY[locale];
  const sep = metaSeparator(locale, '·').trim();
  const badge = channelBadgeText(file, locale);

  return (
    <div
      data-testid={`${testIdPrefix}-meta-${file.app}`}
      className="mt-2.5 flex flex-wrap items-center gap-2 text-xs sm:text-sm text-muted-foreground"
    >
      <span>
        <bdi dir="ltr" className="tabular-nums font-medium text-foreground/90">
          {formatDownloadVersion(file.version, locale)}
        </bdi>
        {locale === 'ar' ? '، ' : ` ${sep} `}
        {formatDownloadSize(file.size, locale)}
        {locale === 'ar' ? '، ' : ` ${sep} `}
        {formatDownloadDate(file.date, locale)}
      </span>
      {badge ? (
        <span
          data-testid={`${testIdPrefix}-channel-${file.app}`}
          className="inline-flex items-center rounded-full border border-border/60 bg-background/50 px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
        >
          {badge}
        </span>
      ) : null}
      <span className="sr-only">{copy.sizeLabel}</span>
    </div>
  );
}

function MoreOptionsDisclosure({
  files,
  locale,
  testIdPrefix,
}: {
  files: PublicDownloadFile[];
  locale: AppLocale;
  testIdPrefix: string;
}) {
  const copy = APPS_COPY[locale];
  const sep = metaSeparator(locale, '·').trim();
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const handleCopy = (id: string, sha256: string) => {
    void navigator.clipboard?.writeText(sha256)?.catch(() => {});
    setCopiedId(id);
    window.setTimeout(() => {
      setCopiedId((cur) => (cur === id ? null : cur));
    }, 1800);
  };

  return (
    <details
      data-testid={`${testIdPrefix}-more-${files[0]!.app}`}
      className="mt-3.5 border-t border-border/40 pt-3"
    >
      <summary className="cursor-pointer select-none text-xs font-medium text-muted-foreground transition-colors hover:text-foreground">
        {copy.moreOptions}
      </summary>
      <ul className="mt-2.5 space-y-2" role="list">
        {files.map((file) => {
          const itemId = `${file.app}-${file.platform}-${file.arch}-${file.kind}`;
          const kind = copy.kindNames[file.kind] ?? file.kind.toUpperCase();
          const arch = formatArchLabel(file.arch, locale);
          const isCopied = copiedId === itemId;
          return (
            <li
              key={itemId}
              data-testid={`${testIdPrefix}-file-${file.app}-${file.platform}-${file.kind}`}
              className="flex min-w-0 flex-col gap-1.5 rounded-xl border border-border/50 bg-background/40 px-3 py-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-foreground">
                  <span className="font-medium">{kind}</span>
                  <span aria-hidden="true" className="text-muted-foreground">
                    {sep}
                  </span>
                  <span className="text-muted-foreground">
                    {arch.ltr ? <bdi dir="ltr">{arch.text}</bdi> : arch.text}
                  </span>
                  <span aria-hidden="true" className="text-muted-foreground">
                    {sep}
                  </span>
                  <span className="text-muted-foreground">
                    {formatDownloadSize(file.size, locale)}
                  </span>
                </div>
                <a
                  href={file.url}
                  download
                  className="shrink-0 text-xs font-semibold text-primary hover:underline"
                >
                  {copy.downloadAction}
                </a>
              </div>
              <div className="flex min-w-0 items-center gap-2 text-[11px] text-muted-foreground">
                <span className="shrink-0 font-medium">SHA-256</span>
                <code
                  className="min-w-0 flex-1 truncate font-mono text-muted-foreground/90"
                  dir="ltr"
                  title={file.sha256}
                >
                  {file.sha256}
                </code>
                <button
                  type="button"
                  data-testid={`${testIdPrefix}-copy-${file.app}-${file.platform}-${file.kind}`}
                  aria-label={`${copy.copyAction} ${copy.checksumLabel}`}
                  onClick={() => handleCopy(itemId, file.sha256)}
                  className="shrink-0 cursor-pointer rounded-md border border-border/60 px-2 py-0.5 text-[11px] font-medium text-foreground/85 transition-colors hover:border-border hover:bg-background/70"
                >
                  {isCopied ? copy.copiedLabel : copy.copyAction}
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </details>
  );
}

function StoreBadges({ stores, locale, testIdPrefix }: { stores: StoreListing[]; locale: AppLocale; testIdPrefix: string }) {
  return (
    <div className="flex flex-wrap items-start gap-x-6 gap-y-2">
      {stores.map((listing) => (
        <StoreBadge
          key={listing.store}
          listing={listing}
          locale={locale}
          testId={`${testIdPrefix}-store-${listing.app}-${listing.store}`}
        />
      ))}
    </div>
  );
}

function PrimarySpotlight({
  app,
  group,
  platform,
  stores,
  otherGroups,
  locale,
  testIdPrefix,
  unavailableOs = null,
  onSelectPlatform,
  showPlatformTabs = true,
}: {
  app: PublicDownloadApp;
  group: PlatformGroup | null;
  /** The system the panel is about; null when nothing says which */
  platform: PublicDownloadPlatform | null;
  stores: StoreListing[];
  otherGroups: PlatformGroup[];
  locale: AppLocale;
  testIdPrefix: string;
  unavailableOs?: PublicDownloadPlatform | null;
  onSelectPlatform?: (platform: PublicDownloadPlatform) => void;
  showPlatformTabs?: boolean;
}) {
  const copy = APPS_COPY[locale];
  const primaryFile = group?.files[0] ?? null;
  const unsignedText = primaryFile ? unsignedWarningText(primaryFile, locale) : null;
  const mainStores = stores.filter((s) => isStoreFor(s, platform));
  const mobileStores = stores.filter((s) => !isStoreFor(s, platform));
  const hasMain = mainStores.length > 0 || primaryFile !== null || unavailableOs !== null;

  return (
    <div
      data-testid={`${testIdPrefix}-spotlight-${app}`}
      className="min-w-0 rounded-2xl border p-4 sm:p-5"
      style={{
        background: 'var(--aun-glass-lite-surface)',
        borderColor: 'color-mix(in srgb, var(--aun-glass-edge) 45%, transparent)',
      }}
    >
      {mainStores.length > 0 ? (
        <>
          <StoreBadges stores={mainStores} locale={locale} testIdPrefix={testIdPrefix} />
          {group ? <MoreOptionsDisclosure files={group.files} locale={locale} testIdPrefix={testIdPrefix} /> : null}
        </>
      ) : primaryFile && group ? (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <a
              href={primaryFile.url}
              download
              data-testid={`${testIdPrefix}-cta-${app}`}
              className="aun-btn aun-btn-filled inline-flex items-center gap-2.5 px-5 py-2.5 text-sm sm:text-base font-semibold no-underline"
            >
              <OsIcon platform={primaryFile.platform} size={22} />
              <span>{copy.downloadFor(primaryFile.platform)}</span>
            </a>
          </div>

          <PrimaryMetaLine file={primaryFile} locale={locale} testIdPrefix={testIdPrefix} />

          {unsignedText ? (
            <p
              data-testid={`${testIdPrefix}-unsigned-${app}`}
              className="mt-1.5 text-xs text-muted-foreground/90"
            >
              {unsignedText}
            </p>
          ) : null}

          <MoreOptionsDisclosure files={group.files} locale={locale} testIdPrefix={testIdPrefix} />
        </>
      ) : unavailableOs ? (
        <p
          data-testid={`${testIdPrefix}-unavailable-${app}`}
          className="text-sm text-muted-foreground"
        >
          {copy.notAvailableFor(unavailableOs)}
        </p>
      ) : null}

      {mobileStores.length > 0 ? (
        <div
          data-testid={`${testIdPrefix}-mobile-stores-${app}`}
          className={hasMain ? 'mt-3.5 border-t border-border/40 pt-3' : ''}
        >
          <p className="text-xs font-medium text-muted-foreground">{copy.mobileSection}</p>
          <StoreBadges stores={mobileStores} locale={locale} testIdPrefix={testIdPrefix} />
        </div>
      ) : null}

      {showPlatformTabs && otherGroups.length > 0 && onSelectPlatform ? (
        <div
          className={`${hasMain || mobileStores.length > 0 ? 'mt-3.5 border-t border-border/40 pt-3' : ''} flex flex-wrap items-center gap-1.5`}
        >
          <span className="me-1 text-[11px] font-medium text-muted-foreground">
            {copy.otherPlatforms}
          </span>
          {otherGroups.map((other) => (
            <button
              key={other.platform}
              type="button"
              data-testid={`${testIdPrefix}-tab-${app}-${other.platform}`}
              onClick={() => onSelectPlatform(other.platform)}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-border/60 bg-background/40 px-2.5 py-1 text-xs font-medium text-foreground/90 transition-colors hover:border-border hover:bg-background/80"
            >
              <OsIcon platform={other.platform} size={18} />
              <span>{copy.platformNames[other.platform]}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function CompactInstallerList({
  title,
  groups,
  locale,
}: {
  title?: string;
  groups: PlatformGroup[];
  locale: AppLocale;
}) {
  const copy = APPS_COPY[locale];
  if (groups.length === 0) return null;

  return (
    <div className="mt-3 space-y-2">
      {title ? <p className="text-xs font-medium text-muted-foreground">{title}</p> : null}
      <ul
        className="divide-y divide-border/50 rounded-xl border border-border/60 bg-background/40"
        role="list"
      >
        {groups.map((grp) => {
          const file = grp.files[0]!;
          const kind = copy.kindNames[file.kind] ?? file.kind.toUpperCase();
          return (
            <li key={grp.platform} className="flex items-center justify-between gap-3 px-3.5 py-2.5">
              <div className="flex min-w-0 items-center gap-2.5">
                <OsIcon platform={grp.platform} size={20} className="shrink-0 text-foreground/85" />
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-foreground">
                    {copy.platformNames[grp.platform]}
                  </p>
                  <p className="truncate text-xs text-muted-foreground">
                    {formatDownloadMeta([kind, formatDownloadSize(file.size, locale)], locale)}
                  </p>
                </div>
              </div>
              <a
                href={file.url}
                download
                className="shrink-0 rounded-full border border-border/70 px-3 py-1 text-xs font-semibold text-foreground hover:border-[var(--aun-glass-edge)]"
              >
                {copy.downloadAction}
              </a>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function AppsDownloadPage({
  locale,
  downloads,
  stores = [],
  initialOs = null,
}: {
  locale: AppLocale;
  downloads: PublicDownloadsResponse;
  stores?: StoreListing[];
  initialOs?: PublicDownloadPlatform | null;
}) {
  const copy = APPS_COPY[locale];
  const [detectedOs, setDetectedOs] = useState<PublicDownloadPlatform | null>(initialOs);
  const [selectedByApp, setSelectedByApp] = useState<
    Partial<Record<PublicDownloadApp, PublicDownloadPlatform>>
  >({});

  useEffect(() => {
    if (typeof navigator === 'undefined') return;
    if (navigator.userAgent && !/jsdom/i.test(navigator.userAgent)) {
      setDetectedOs(detectDownloadOs(navigator.userAgent, navigator.maxTouchPoints ?? 0));
    }
  }, []);

  const appSections = PUBLIC_DOWNLOAD_APPS.map((app) => {
    const appFiles = downloads.files.filter((f) => f.app === app);
    const groups = groupDownloadArtifactsByPlatform(appFiles);
    return { app, groups, appStores: stores.filter((s) => s.app === app) };
  }).filter((entry) => entry.groups.length > 0 || entry.appStores.length > 0);

  return (
    <main
      id={MAIN_CONTENT_ID}
      dir={locale === 'ar' ? 'rtl' : 'ltr'}
      data-testid="apps-download-page"
      className="mx-auto flex w-full max-w-[960px] flex-col gap-10 px-4 py-8 sm:px-6 sm:py-12"
    >
      <header>
        <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-foreground">
          {copy.title}
        </h1>
        <p className="mt-2 text-sm sm:text-base text-muted-foreground">{downloads.files.some((f) => isDesktopPlatform(f.platform)) ? copy.lead : copy.leadMobile}</p>
        <hr
          aria-hidden="true"
          className="mt-5 h-px w-full border-0"
          style={{
            background: 'linear-gradient(to inline-end, var(--aun-glass-edge), transparent)',
          }}
        />
      </header>

      {appSections.map(({ app, groups, appStores }, index) => {
        const meta = copy.appNames[app];
        const desktopGroups = groups.filter((g) => isDesktopPlatform(g.platform));
        const mobileGroups = groups.filter((g) => isMobilePlatform(g.platform));
        const otherGroups = groups.filter(
          (g) => !isDesktopPlatform(g.platform) && !isMobilePlatform(g.platform),
        );

        const selectedPlatform = selectedByApp[app];
        const desktopPrimary = selectedPlatform
          ? groups.find((g) => g.platform === selectedPlatform) ?? null
          : detectedOs !== null
            ? groups.find((g) => g.platform === detectedOs) ?? null
            : desktopGroups[0] ?? groups[0] ?? null;
        const desktopPlatform = desktopPrimary?.platform ?? detectedOs;
        // An app with store pages only has nothing to say about other systems
        const desktopUnavailableOs =
          groups.length > 0 && !desktopPrimary && detectedOs !== null && !appStores.some((s) => isStoreFor(s, detectedOs))
            ? detectedOs
            : null;
        const desktopAlternatives = desktopPrimary
          ? groups.filter((g) => g.platform !== desktopPrimary.platform)
          : groups;

        const hasMobile = mobileGroups.length > 0 || appStores.length > 0;
        const isMobileDetectedOs = detectedOs !== null && isMobilePlatform(detectedOs);
        const mobilePrimary = isMobileDetectedOs
          ? mobileGroups.find((g) => g.platform === detectedOs) ?? null
          : mobileGroups[0] ?? null;
        const mobilePlatform = mobilePrimary?.platform ?? detectedOs;
        const mobileUnavailableOs =
          groups.length > 0 && !mobilePrimary && isMobileDetectedOs && !appStores.some((s) => isStoreFor(s, detectedOs))
            ? detectedOs
            : null;
        const mobileSecondaryGroups = mobilePrimary
          ? [
              ...desktopGroups,
              ...otherGroups,
              ...mobileGroups.filter((g) => g.platform !== mobilePrimary.platform),
            ]
          : [...mobileGroups, ...desktopGroups, ...otherGroups];

        const desktopAnchorId =
          app === 'studio' && desktopGroups.length > 0 ? 'desktop-studio' : undefined;
        const mobileAnchorId =
          app === 'studio' && hasMobile ? 'mobile-studio' : undefined;

        return (
          <section
            key={app}
            aria-labelledby={`app-heading-${app}`}
            data-testid={`apps-section-${app}`}
            className={`${hasMobile ? 'order-1 md:order-none' : 'order-2 md:order-none'} ${index > 0 ? 'md:border-t md:border-border/40 md:pt-10' : ''} grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1fr)_420px] lg:items-start lg:gap-10`}
          >
            <div className="min-w-0 max-w-md">
              <h2
                id={`app-heading-${app}`}
                className="text-lg sm:text-xl font-semibold tracking-tight text-foreground"
              >
                {meta.name}
              </h2>
              <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
                {meta.description}
              </p>
            </div>

            <div className="min-w-0 w-full md:max-w-[420px] lg:w-[420px] lg:justify-self-end">
              <div
                id={desktopAnchorId}
                data-testid={`apps-desktop-view-${app}`}
                className="hidden md:block"
              >
                <PrimarySpotlight
                  app={app}
                  group={desktopPrimary}
                  platform={desktopPlatform}
                  stores={appStores}
                  otherGroups={desktopAlternatives}
                  unavailableOs={desktopUnavailableOs}
                  locale={locale}
                  testIdPrefix="desktop"
                  onSelectPlatform={(platform) =>
                    setSelectedByApp((prev) => ({ ...prev, [app]: platform }))
                  }
                />
              </div>

              <div
                id={mobileAnchorId}
                data-testid={`apps-mobile-view-${app}`}
                className="md:hidden"
              >
                {mobilePrimary || mobileUnavailableOs || appStores.length > 0 ? (
                  <>
                    <PrimarySpotlight
                      app={app}
                      group={mobilePrimary}
                      platform={mobilePlatform}
                      stores={appStores}
                      otherGroups={[]}
                      unavailableOs={mobileUnavailableOs}
                      locale={locale}
                      testIdPrefix="mobile"
                      showPlatformTabs={false}
                    />
                    {mobileSecondaryGroups.length > 0 ? (
                      <CompactInstallerList
                        title={
                          mobileUnavailableOs && mobileGroups.length > 0
                            ? copy.otherPlatforms
                            : desktopGroups.length > 0
                              ? copy.desktopInstallers
                              : copy.otherPlatforms
                        }
                        groups={mobileSecondaryGroups}
                        locale={locale}
                      />
                    ) : null}
                  </>
                ) : (
                  <CompactInstallerList
                    title={desktopGroups.length > 0 ? copy.desktopInstallers : copy.otherPlatforms}
                    groups={mobileSecondaryGroups}
                    locale={locale}
                  />
                )}
              </div>
            </div>
          </section>
        );
      })}
    </main>
  );
}
