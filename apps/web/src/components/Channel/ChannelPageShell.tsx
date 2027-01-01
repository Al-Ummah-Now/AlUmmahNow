import type { Channel } from '@al-ummah/shared-types';
import { ChannelHeader } from '@/components/Channel/ChannelHeader';
import { ChannelTabBar } from '@/components/ChannelTabs';
import { ChannelViewerProvider } from '@/components/Channel/ChannelViewerContext';
import { BlockedChannelGate } from '@/components/viewer-blocks/BlockedChannelGate';
import { OpenInAppBar } from '@/components/open-in-app/OpenInAppBar';
import { channelOwnName } from '@/lib/channel-name';
import { getTranslations } from '@/lib/i18n';
import { getChannelSubscriptionStatus } from '@/lib/api/channels';
import { getCurrentUserId } from '@/lib/channel-utils';
import { firstPaintRole } from '@/lib/channels/first-role';
import { withinBudget } from '@/lib/ssr/first-data';
import { scholarSlugForChannel } from '@/lib/scholars/lookup';
import { deriveWwwUrl, scholarPageUrl } from '@/lib/scholars/sites';

interface ChannelPageShellProps {
  channel: Channel;
  locale: string;
  isOwner: boolean;
  children: React.ReactNode;
}

/** How long the page waits to learn the member's role here and whether they subscribe */
const VIEWER_BUDGET_MS = 500;

/** Undefined for a visitor, and when the API was late or did not say */
const memberSubscribes = (channelId: string) =>
  withinBudget(
    async () => ((await getCurrentUserId()) ? (await getChannelSubscriptionStatus(channelId))?.result?.isSubscribed : undefined),
    VIEWER_BUDGET_MS,
  );

/**
 * Channel page chrome shared by /[locale]/channels/[id] and the @handle route
 * (/[locale]/@{handle}, served by /[locale]/c/[handle]): header (banner,
 * avatar, name, @handle, subscribe or owner actions), tab bar and content.
 */
export async function ChannelPageShell({ channel, locale, isOwner, children }: ChannelPageShellProps) {
  // A scholar's channel links to their page on www (articles + videos, AlUmmahNowCMS docs/SCHOLARS.md)
  const www = deriveWwwUrl(process.env.OPENAUTH_ISSUER || process.env.Issuer, process.env.WWW_URL);
  const [scholarSlug, subscribed, role] = await Promise.all([
    www ? scholarSlugForChannel(channel.id) : null,
    isOwner ? undefined : memberSubscribes(channel.id),
    isOwner ? undefined : withinBudget(() => firstPaintRole(channel.id), VIEWER_BUDGET_MS),
  ]);
  const t = getTranslations(locale as 'en' | 'ar');

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-950">
      {/* Channel Header (banner, avatar, name, subscribe / owner actions) */}
      <ChannelHeader channel={channel} locale={locale} isOwner={isOwner} initialSubscribed={subscribed} initialRole={role} />
      {scholarSlug ? (
        <div className="container mx-auto px-4 pt-3">
          <a
            href={scholarPageUrl(www, locale, scholarSlug)}
            data-testid="channel-scholar-page"
            className="inline-flex items-center gap-2 text-sm font-medium text-[var(--fanous-color-link)] hover:underline"
          >
            {t.navigation.scholarPage}
            <span aria-hidden="true" className="rtl:rotate-180">→</span>
          </a>
        </div>
      ) : null}

      {/* A channel the viewer blocked shows "You blocked this channel" instead (wiki AUN-VIEWER-BLOCKS) */}
      <BlockedChannelGate channelId={channel.id} name={channelOwnName(channel, locale) || channel.name || ''}>
        {/* The app opens a channel by its @handle only */}
        {channel.handle && <OpenInAppBar target={{ kind: 'channel', handle: channel.handle }} place="channel" />}
        {/* Channel Tabs - Query param-based with database config */}
        <ChannelTabBar channelId={channel.id} isOwner={isOwner} />

        {/* Tab Content */}
        <div className="container mx-auto px-4 py-6">
          <ChannelViewerProvider channelId={channel.id} isOwner={isOwner}>{children}</ChannelViewerProvider>
        </div>
      </BlockedChannelGate>
    </div>
  );
}
