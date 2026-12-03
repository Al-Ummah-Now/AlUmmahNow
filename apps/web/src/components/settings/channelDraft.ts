/**
 * Draft model of Studio's Customisation → Profile: the values shown and edited
 * in place across the channel header and About section, plus the
 * offline-downloads default, and which fields differ from the saved channel.
 */
import type { Channel } from '@al-ummah/shared-types';
import type { ChannelLink } from '@/lib/api/channel-profile';
import { normalizeHandle } from '@/components/settings/useHandleAvailability';
import { englishOf } from '@/lib/localized-input';

export interface ChannelDraft {
  nameEn: string;
  nameAr: string;
  descriptionEn: string;
  descriptionAr: string;
  handle: string;
  links: ChannelLink[];
  contactEmail: string;
  location: string;
  avatarUrl: string;
  coverUrl: string;
  defaultAllowDownloads: boolean;
}

export type ChannelDraftField =
  | 'nameEn'
  | 'nameAr'
  | 'descriptionEn'
  | 'descriptionAr'
  | 'handle'
  | 'links'
  | 'contactEmail'
  | 'location'
  | 'defaultAllowDownloads';

type ChannelWithDownloads = Channel & { defaultAllowDownloads?: boolean };

export function channelDraftFrom(channel: ChannelWithDownloads): ChannelDraft {
  return {
    nameEn: englishOf(channel.name, channel.nameLocalized),
    nameAr: channel.nameLocalized?.ar || '',
    descriptionEn: englishOf(channel.description, channel.descriptionLocalized),
    descriptionAr: channel.descriptionLocalized?.ar || '',
    handle: channel.handle || '',
    links: (channel.links || []).map((l) => ({ ...l })),
    contactEmail: channel.contactEmail || '',
    location: channel.location || '',
    avatarUrl: channel.avatarUrl || '',
    coverUrl: channel.coverUrl || '',
    defaultAllowDownloads: channel.defaultAllowDownloads !== false,
  };
}

const cleanLinks = (links: ChannelLink[]) =>
  links.filter((l) => l.title.trim() || l.url.trim()).map((l) => `${l.title.trim()}\0${l.url.trim()}`);

export function changedChannelFields(saved: ChannelDraft, draft: ChannelDraft): ChannelDraftField[] {
  const changed: ChannelDraftField[] = [];
  if (draft.nameEn.trim() !== saved.nameEn.trim()) changed.push('nameEn');
  if (draft.nameAr.trim() !== saved.nameAr.trim()) changed.push('nameAr');
  if (draft.descriptionEn.trim() !== saved.descriptionEn.trim()) changed.push('descriptionEn');
  if (draft.descriptionAr.trim() !== saved.descriptionAr.trim()) changed.push('descriptionAr');
  const nextHandle = normalizeHandle(draft.handle);
  if (nextHandle !== saved.handle && !(nextHandle === '' && saved.handle !== '')) changed.push('handle');
  if (JSON.stringify(cleanLinks(draft.links)) !== JSON.stringify(cleanLinks(saved.links))) changed.push('links');
  if (draft.contactEmail.trim() !== saved.contactEmail.trim()) changed.push('contactEmail');
  if (draft.location.trim() !== saved.location.trim()) changed.push('location');
  if (draft.defaultAllowDownloads !== saved.defaultAllowDownloads) changed.push('defaultAllowDownloads');
  return changed;
}
