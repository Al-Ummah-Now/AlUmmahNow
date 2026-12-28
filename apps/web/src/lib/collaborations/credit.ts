import { joinedChannelNames, type VideoCollaborator } from '@al-ummah/shared-types';
import { channelLabel, channelOwnName, type ChannelNamed } from '@/lib/channel-name';

/** One channel of a credit: the owner first, then the collaborators in the owner's order. */
export interface CreditChannel {
  id?: string;
  name: string;
  handle?: string;
  avatarUrl?: string;
  isVerified?: boolean;
  subscriberCount?: number;
  isSubscribed?: boolean;
}

export interface CreditedVideo extends ChannelNamed {
  channelId?: string | null;
  channelAvatar?: string | null;
  /** The same picture on list answers */
  channelAvatarUrl?: string | null;
  channelHandle?: string | null;
  channelVerified?: boolean;
  collaborators?: readonly VideoCollaborator[];
}

/** The channels named on a video, owner first. One entry when it has no collaborators. */
export function creditChannels(video: CreditedVideo, lang: string): CreditChannel[] {
  const owner: CreditChannel = {
    id: video.channelId ?? undefined,
    name: channelLabel(video, lang),
    handle: video.channelHandle ?? undefined,
    avatarUrl: video.channelAvatar || video.channelAvatarUrl || undefined,
    isVerified: video.channelVerified,
  };
  const others = (video.collaborators ?? []).map(({ nameLocalized, name, ...rest }) => ({ ...rest, name: channelOwnName({ name, nameLocalized }, lang) }));
  return [owner, ...others];
}

/** «و» joins an Arabic name directly; before a name in Latin letters it takes a space. */
export function joinWord(and: string, next: string): string {
  return and.endsWith(' ') || /^[\u0600-\u06FF]/.test(next.trim()) ? and : `${and} `;
}

/** The credit as one plain text (players, listen mode, labels). '' when the video names no channel. */
export function creditNames(video: CreditedVideo | null | undefined, lang: string): string {
  return video ? joinedChannelNames(creditChannels(video, lang).map((channel) => channel.name), lang) : '';
}
