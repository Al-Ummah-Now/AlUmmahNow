import Link from '@/components/common/AppLink';
import { ArrowRightLeft, ChevronRight, LayoutGrid, Layers, ListVideo, Pencil, Users, UserCheck, Video } from 'lucide-react';
import { requireChannelPage } from '@/lib/channels/guard';
import { canOpenSettingsPage } from '@/lib/channels/permissions';
import { getFeatures } from '@/lib/features/server';
import { getTranslations } from '@/lib/i18n';

interface ChannelSettingsPageProps {
  params: Promise<{
    locale: string;
    id: string;
  }>;
}

/**
 * Channel settings overview. The layout (role guard, channel header and
 * settings tabs) wraps it; this lists what each permitted section changes
 * on frosted Surfaces cards.
 */
export default async function ChannelSettingsPage({ params }: ChannelSettingsPageProps) {
  const { locale, id } = await params;
  const role = await requireChannelPage(locale, id, 'overview');
  // Hidden when off: Move channel only for the owner, while the channelMove switch is on
  const canMove = role === 'owner' && (await getFeatures()).channelMove === true;

  const t = getTranslations(locale as 'en' | 'ar');
  const base = `/${locale}/settings/channel/${id}`;

  const sections = [
    canOpenSettingsPage(role, 'edit') && {
      key: 'edit',
      href: `${base}/edit`,
      icon: Pencil,
      title: t.channel.customizeChannel,
      description: t.channel.editChannelDetails,
    },
    canOpenSettingsPage(role, 'videos') && {
      key: 'videos',
      href: `/${locale}/studio/${id}/content/videos`,
      icon: Video,
      title: t.video.videoManagement,
      description: t.video.manageVideosDescription || 'Manage your channel videos',
    },
    canOpenSettingsPage(role, 'playlists') && {
      key: 'playlists',
      href: `${base}/playlists`,
      icon: ListVideo,
      title: t.playlist.managePlaylists,
      description: t.playlist.managePlaylistsDescription,
    },
    canOpenSettingsPage(role, 'tabs') && {
      key: 'tabs',
      href: `${base}/tabs`,
      icon: Layers,
      title: t.channel.tabs?.manage_tabs || 'Manage Tabs',
      description: t.channel.tabs?.manage_tabs_description || 'Customize channel tabs',
    },
    canOpenSettingsPage(role, 'sections') && {
      key: 'sections',
      href: `${base}/sections`,
      icon: LayoutGrid,
      title: t.channel.manageSections || 'Manage Sections',
      description: t.channel.customizeChannelLayout || 'Customize layout',
    },
    canOpenSettingsPage(role, 'community') && {
      key: 'community',
      href: `${base}/community`,
      icon: Users,
      title: t.channel.communitySettings || 'Community',
      description: t.channel.manageCommunityPosts || 'Manage posts',
    },
    canOpenSettingsPage(role, 'team') && {
      key: 'team',
      href: `${base}/team`,
      icon: UserCheck,
      title: t.channelRoles.team,
      description:
        role === 'owner'
          ? t.channelRoles.teamDescription
          : t.channelRoles.yourRole.replace('{role}', t.channelRoles.roles[role]),
    },
    canMove && {
      key: 'move',
      href: `${base}/move`,
      icon: ArrowRightLeft,
      title: t.channelMoves.title,
      description: t.channelMoves.description,
    },
  ].filter((item): item is { key: string; href: string; icon: typeof Pencil; title: string; description: string } => Boolean(item));

  return (
    <div className="container mx-auto px-4 py-6 md:py-8" dir={locale === 'ar' ? 'rtl' : 'ltr'}>
      <h2 className="sr-only">{t.channel.channelSettings}</h2>
      <ul className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {sections.map(({ key, href, icon: Icon, title, description }) => (
          <li key={key}>
            <Link
              href={href}
              className="c group flex items-center gap-4 p-4 md:p-5 min-h-20 transition-colors hover:border-[var(--inline-edit-ring)]"
              data-testid={`channel-settings-${key}`}
            >
              <Icon className="w-5 h-5 shrink-0 text-[var(--inline-edit-ring)]" aria-hidden="true" />
              <span className="flex-1 min-w-0">
                <span className="block font-semibold text-foreground">{title}</span>
                <span className="block text-sm text-muted-foreground mt-0.5">{description}</span>
              </span>
              <ChevronRight className="w-5 h-5 shrink-0 text-muted-foreground rtl:rotate-180 group-hover:text-[var(--inline-edit-ring)]" aria-hidden="true" />
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
