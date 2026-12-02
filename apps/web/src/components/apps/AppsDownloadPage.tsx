/**
 * Public Apps download page for the videos site (owner decisions 2026-12-02).
 * Built with Fawanees frosted-glass info cards (.pb-glass / .pb-t-raised).
 * Renders desktop and mobile groups responsively so phones lead with mobile apps
 * and desktop computers lead with desktop apps, while hiding unpublished platforms.
 */
import '@al-ummah/shared-types/page-blocks.css';
import type { PublicDownloadApp, PublicDownloadFile, PublicDownloadsResponse } from '@al-ummah/shared-types';
import {
  APPS_COPY,
  channelBadgeText,
  formatArchLabel,
  formatDownloadDate,
  formatDownloadSize,
  formatDownloadVersion,
  isDesktopPlatform,
  isMobilePlatform,
  unsignedWarningText,
  type AppLocale,
} from '@/lib/apps/copy';
import { metaSeparator } from '@/lib/i18n/meta-separator';

interface Props {
  locale: AppLocale;
  downloads: PublicDownloadsResponse | null;
}

const APP_ORDER: readonly PublicDownloadApp[] = ['viewer', 'studio', 'tools'];

interface Group {
  id: 'mobile' | 'desktop' | 'other';
  title: string;
  files: PublicDownloadFile[];
  orderClass: string;
}

function groupByApp(files: PublicDownloadFile[]): Array<{ app: PublicDownloadApp; files: PublicDownloadFile[] }> {
  const out: Array<{ app: PublicDownloadApp; files: PublicDownloadFile[] }> = [];
  for (const app of APP_ORDER) {
    const appFiles = files.filter((f) => f.app === app);
    if (appFiles.length > 0) out.push({ app, files: appFiles });
  }
  return out;
}

export function AppsDownloadPage({ locale, downloads }: Props) {
  const rtl = locale === 'ar';
  const copy = APPS_COPY[locale];
  const files = downloads?.files ?? [];

  const desktopFiles = files.filter((f) => isDesktopPlatform(f.platform));
  const mobileFiles = files.filter((f) => isMobilePlatform(f.platform));
  const otherFiles = files.filter((f) => !isDesktopPlatform(f.platform) && !isMobilePlatform(f.platform));

  const groups: Group[] = [];
  if (mobileFiles.length > 0) {
    groups.push({ id: 'mobile', title: copy.mobileSection, files: mobileFiles, orderClass: 'order-1 md:order-2' });
  }
  if (desktopFiles.length > 0) {
    groups.push({ id: 'desktop', title: copy.desktopSection, files: desktopFiles, orderClass: 'order-2 md:order-1' });
  }
  if (otherFiles.length > 0) {
    groups.push({ id: 'other', title: copy.otherSection, files: otherFiles, orderClass: 'order-3' });
  }

  return (
    <main id="main" dir={rtl ? 'rtl' : 'ltr'} className="pb py-8" data-testid="apps-download-page">
      <div className="pb-b pb-w-content pb-t-none pb-s-m">
        <div className="pb-in pb-glass-stack">
          <header className="pb-glass pb-t-raised pb-glass-box space-y-3" data-testid="apps-hero">
            <h1 className="text-2xl font-bold tracking-tight text-foreground sm:text-3xl">{copy.title}</h1>
            <p className="text-base text-muted-foreground">{copy.lead}</p>
            <div className="rounded-xl border border-border/60 bg-background/40 p-3 text-sm md:hidden" data-testid="apps-phone-mention">
              <p className="font-semibold text-foreground">{copy.phoneCalloutTitle}</p>
              <p className="mt-0.5 text-muted-foreground">{copy.phoneCalloutBody}</p>
            </div>
            <div className="hidden rounded-xl border border-border/60 bg-background/40 p-3 text-sm md:block" data-testid="apps-desktop-mention">
              <p className="font-semibold text-foreground">{copy.desktopCalloutTitle}</p>
              <p className="mt-0.5 text-muted-foreground">{copy.desktopCalloutBody}</p>
            </div>
          </header>

          {downloads === null ? (
            <section className="pb-glass pb-t-raised pb-glass-box space-y-2" data-testid="apps-unavailable">
              <h2 className="text-lg font-semibold text-foreground">{copy.unavailableTitle}</h2>
              <p className="text-sm text-muted-foreground">{copy.unavailableBody}</p>
            </section>
          ) : files.length === 0 ? (
            <section className="pb-glass pb-t-raised pb-glass-box space-y-2" data-testid="apps-empty">
              <h2 className="text-lg font-semibold text-foreground">{copy.emptyTitle}</h2>
              <p className="text-sm text-muted-foreground">{copy.emptyBody}</p>
            </section>
          ) : (
            <div className="flex flex-col gap-6" data-testid="apps-groups">
              {groups.map((group) => (
                <section
                  key={group.id}
                  id={group.id}
                  aria-labelledby={`apps-group-${group.id}`}
                  className={`space-y-4 ${group.orderClass}`}
                  data-testid={`apps-section-${group.id}`}
                >
                  <h2 id={`apps-group-${group.id}`} className="text-xl font-semibold text-foreground">
                    {group.title}
                  </h2>

                  {groupByApp(group.files).map(({ app, files: appFiles }) => {
                    const appInfo = copy.appNames[app];
                    return (
                      <article
                        key={`${group.id}-${app}`}
                        id={app}
                        className="pb-glass pb-t-raised pb-glass-box space-y-4"
                        data-testid={`apps-card-${group.id}-${app}`}
                      >
                        <div className="space-y-1">
                          <h3 className="text-lg font-semibold text-foreground">{appInfo.name}</h3>
                          <p className="text-sm text-muted-foreground">{appInfo.description}</p>
                        </div>

                        <ul className="divide-y divide-border/60">
                          {appFiles.map((file) => {
                            const badge = channelBadgeText(file, locale);
                            const unsignedHelp = unsignedWarningText(file, locale);
                            const platformLabel = copy.platformNames[file.platform] ?? file.platform;
                            const archLabel = formatArchLabel(file.arch, locale);
                            const kindLabel = copy.kindNames[file.kind] ?? file.kind.toUpperCase();
                            const sep = metaSeparator(locale, '·');

                            return (
                              <li
                                key={`${file.app}-${file.platform}-${file.arch}-${file.kind}-${file.channel}`}
                                className="flex flex-col gap-3 py-4 first:pt-1 last:pb-1 sm:flex-row sm:items-start sm:justify-between"
                                data-testid={`download-row-${file.app}-${file.platform}-${file.kind}`}
                              >
                                <div className="min-w-0 flex-1 space-y-1.5">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span className="font-semibold text-foreground">{platformLabel}</span>
                                    <span className="rounded-md border border-border/70 px-2 py-0.5 text-xs text-muted-foreground">
                                      {archLabel.ltr ? <bdi dir="ltr">{archLabel.text}</bdi> : archLabel.text}
                                    </span>
                                    <span className="rounded-md border border-border/70 px-2 py-0.5 text-xs text-muted-foreground">
                                      {kindLabel}
                                    </span>
                                    {badge && (
                                      <span
                                        className="rounded-full border border-border/70 bg-background/60 px-2.5 py-0.5 text-xs font-medium text-foreground"
                                        data-testid={`download-channel-${file.app}-${file.platform}-${file.kind}`}
                                      >
                                        {badge}
                                      </span>
                                    )}
                                  </div>

                                  <p className="text-sm text-muted-foreground">
                                    {copy.versionLabel}: <bdi dir="ltr">{formatDownloadVersion(file.version, locale)}</bdi>
                                    {sep}{copy.releasedLabel}: {formatDownloadDate(file.date, locale)}
                                    {sep}{copy.sizeLabel}: {formatDownloadSize(file.size, locale)}
                                  </p>

                                  {unsignedHelp && (
                                    <p
                                      className="text-xs text-muted-foreground"
                                      data-testid={`download-unsigned-${file.app}-${file.platform}-${file.kind}`}
                                    >
                                      {unsignedHelp}
                                    </p>
                                  )}

                                  <details className="text-xs text-muted-foreground">
                                    <summary className="cursor-pointer select-none hover:text-foreground">
                                      {copy.checksumLabel}
                                    </summary>
                                    <code dir="ltr" className="mt-1 block break-all rounded bg-background/60 p-2 font-mono text-[11px] text-foreground">
                                      {file.sha256}
                                    </code>
                                  </details>
                                </div>

                                <div className="shrink-0">
                                  <a
                                    href={file.url}
                                    rel="noopener noreferrer"
                                    className="inline-flex min-h-11 items-center justify-center rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition hover:opacity-90"
                                    data-testid={`download-link-${file.app}-${file.platform}-${file.kind}`}
                                  >
                                    {copy.downloadAction} (<bdi dir="ltr">{file.kind.toUpperCase()}</bdi>)
                                  </a>
                                </div>
                              </li>
                            );
                          })}
                        </ul>
                      </article>
                    );
                  })}
                </section>
              ))}
            </div>
          )}
        </div>
      </div>
    </main>
  );
}
