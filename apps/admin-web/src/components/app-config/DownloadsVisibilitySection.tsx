'use client';

import Link from '@/components/AppLink';
import {
  DOWNLOAD_ARTIFACT_KINDS_BY_PLATFORM,
  PUBLIC_DOWNLOAD_APPS,
  downloadsVisibilityKey,
  type PublicDownloadApp,
  type PublicDownloadPlatform,
} from '@al-ummah/shared-types';
import type { AppReleasesView } from '@/lib/api/appConfig';
import { useLanguage } from '@/i18n/I18nProvider';
import type { MessageKey } from '@/i18n/translate';

import { HelpCard } from '@/components/help/HelpCard';
const PUBLIC_PLATFORMS_DEFAULT: readonly PublicDownloadPlatform[] = ['windows', 'macos', 'linux', 'android'];

interface Props {
  view: AppReleasesView | null;
  visibility: Record<string, boolean>;
  busy: boolean;
  onToggle: (app: PublicDownloadApp, platform: PublicDownloadPlatform) => void;
}

export function DownloadsVisibilitySection({ view, visibility, busy, onToggle }: Props) {
  const { t } = useLanguage();

  return (
    <HelpCard id="downloads-visibility" help="app-config.downloads-visibility" aria-labelledby="releases-downloads-visibility" className="space-y-3 rounded-lg border border-border bg-surface p-4" data-testid="app-downloads-visibility">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="releases-downloads-visibility" className="text-base font-semibold text-fg">
          {t('appConfig.releases.downloadsTitle')}
        </h2>
        <Link href="/features" className="text-sm font-medium text-primary hover:underline" data-testid="app-downloads-features-link">
          {t('appConfig.releases.downloadsFeatureLink')}
        </Link>
      </div>
      <p className="text-sm text-fg-muted">{t('appConfig.releases.downloadsHint')}</p>
      <div className="grid gap-4 md:grid-cols-3">
        {PUBLIC_DOWNLOAD_APPS.map((app) => {
          const indexed = Object.values(view?.entries ?? {}).filter((e) => e.app === app && !e.private);
          const platforms = Array.from(
            new Set<PublicDownloadPlatform>([
              ...PUBLIC_PLATFORMS_DEFAULT,
              ...(indexed
                .map((e) => e.platform)
                .filter((p): p is PublicDownloadPlatform => p !== 'web' && Object.hasOwn(DOWNLOAD_ARTIFACT_KINDS_BY_PLATFORM, p))),
            ]),
          );
          return (
            <div key={app} className="space-y-2 rounded-md border border-border bg-surface-2/50 p-3" data-testid={`downloads-vis-app-${app}`}>
              <h3 className="text-sm font-semibold text-fg">{t(`appConfig.appNames.${app}` as MessageKey)}</h3>
              <ul className="divide-y divide-border text-sm">
                {platforms.map((platform) => {
                  const key = downloadsVisibilityKey(app, platform);
                  const isShown = visibility[key] === true;
                  const match = indexed.find((e) => e.platform === platform);
                  const appName = t(`appConfig.appNames.${app}` as MessageKey);
                  const platformName = t(`appConfig.platformNames.${platform}` as MessageKey);
                  return (
                    <li key={platform} data-setting={`downloads-visibility.${app}.${platform}`} className="flex items-center justify-between gap-2 py-2 first:pt-1 last:pb-1">
                      <div className="min-w-0">
                        <div className="font-medium text-fg">{platformName}</div>
                        <div className="truncate text-xs text-fg-muted">
                          {match ? <bdi dir="ltr">{match.version}</bdi> : t('appConfig.releases.downloadsNoReleaseYet')}
                        </div>
                      </div>
                      <label className="inline-flex shrink-0 cursor-pointer items-center gap-2">
                        <span className={isShown ? 'text-xs font-medium text-success-fg' : 'text-xs text-fg-muted'}>
                          {isShown ? t('appConfig.releases.downloadsShown') : t('appConfig.releases.downloadsHidden')}
                        </span>
                        <input
                          type="checkbox"
                          className="h-4 w-4 rounded border-border accent-primary"
                          checked={isShown}
                          disabled={busy}
                          aria-label={t('appConfig.releases.downloadsToggleAria', { app: appName, platform: platformName })}
                          data-testid={`downloads-vis-${app}-${platform}`}
                          onChange={() => onToggle(app, platform)}
                        />
                      </label>
                    </li>
                  );
                })}
              </ul>
            </div>
          );
        })}
      </div>
    </HelpCard>
  );
}
