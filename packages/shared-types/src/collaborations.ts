/**
 * Channel collaborations on a video (AUN-958, docs/features/collaborations.md): the owner channel invites
 * other channels, and each one that accepts is named on the video and shows it on its own page. It gives
 * nobody a role (that is channel-roles.ts): only the owner channel edits the video.
 */

import { formatNumber } from './locale-format.ts';

/** What can carry a credit: a video (Shorts and premieres too), or the recording of an ended live stream. */
export const COLLABORATION_ITEM_KINDS = ['video', 'stream'] as const;
export type CollaborationItemKind = (typeof COLLABORATION_ITEM_KINDS)[number];

/** `waiting` and `accepted` are open; every other state is final, and inviting again makes a new row. */
export const COLLABORATION_STATES = ['waiting', 'accepted', 'declined', 'cancelled', 'expired', 'removed', 'withdrawn'] as const;
export type CollaborationState = (typeof COLLABORATION_STATES)[number];

/** Changes to the video its collaborators are told about; the states are events too. */
export const COLLABORATION_ITEM_EVENTS = ['file_replaced', 'audience_changed', 'taken_down'] as const;
export type CollaborationEvent = CollaborationState | (typeof COLLABORATION_ITEM_EVENTS)[number];

/** Collaborators one video can have, waiting invitations included, until an admin changes it. */
export const DEFAULT_MAX_COLLABORATORS = 10;
/** What an admin may set it to. */
export const MAX_COLLABORATORS_RANGE = { min: 1, max: 20 } as const;
/** The reason an admin writes when taking a channel off a video; both channels read it. */
export const COLLABORATION_REMOVE_REASON = { min: 10, max: 500 } as const;
/** Days an invitation waits for its answer. */
export const COLLABORATION_INVITE_DAYS = 14;
/** After this many declines for one video, the channel is not asked about it again. */
export const MAX_COLLABORATION_DECLINES = 2;
/** Invitations one person can send per hour, and one channel per day. Counted apart from team invitations. */
export const COLLABORATION_INVITE_RATE = { perInviterHour: 30, perChannelDay: 100 } as const;

/** Who may invite a channel. */
export const COLLABORATION_AUDIENCES = ['anyone', 'subscribed', 'nobody'] as const;
export type CollaborationAudience = (typeof COLLABORATION_AUDIENCES)[number];

/** One credited channel on a public answer, in the owner's order. */
export interface VideoCollaborator {
  id: string;
  name: string;
  nameLocalized?: Record<string, string>;
  handle?: string;
  avatarUrl?: string;
  isVerified: boolean;
  /** The video's own page only */
  subscriberCount?: number;
  /** The video's own page, for a signed-in viewer */
  isSubscribed?: boolean;
}

/**
 * On every video and stream answer. Left out when there is none, the feature is off or they could not be
 * read: a client then shows the owner channel alone. Never an empty list.
 */
export interface WithCollaborators {
  collaborators?: VideoCollaborator[];
}

/** One invitation or credit in the videos admin. */
export interface AdminCollaboration {
  id: string;
  state: CollaborationState;
  item: { kind: CollaborationItemKind; id: string; /** Empty when the video is gone */ title: string; titleLocalized?: Record<string, string | null> };
  ownerChannel: AdminCollaborationChannel;
  /** The channel that was invited */
  channel: AdminCollaborationChannel;
  analytics: boolean;
  /** When it reached this state, and the person who did it; no person: it ended by itself */
  since: string;
  by?: { id: string; name?: string };
}
export interface AdminCollaborationChannel {
  id: string;
  /** Empty when the channel is gone */
  name: string;
  nameLocalized?: Record<string, string>;
}
export interface AdminCollaborationPage {
  items: AdminCollaboration[];
  cursor: string | null;
}

export const isCollaborationState = (value: unknown): value is CollaborationState =>
  typeof value === 'string' && (COLLABORATION_STATES as readonly string[]).includes(value);
export const isCollaborationItemKind = (value: unknown): value is CollaborationItemKind =>
  typeof value === 'string' && (COLLABORATION_ITEM_KINDS as readonly string[]).includes(value);
export const isCollaborationAudience = (value: unknown): value is CollaborationAudience =>
  typeof value === 'string' && (COLLABORATION_AUDIENCES as readonly string[]).includes(value);

/** What an invited channel reads of other channels' videos: not for a banned person or an account waiting for deletion. */
export const COLLABORATION_READS: readonly RegExp[] = [/^\/api\/collaborations\//, /^\/api\/channels\/[^/]+\/collaborations\/?$/];

/** How many channels follow the first one: "and 3 more"; «وقناة أخرى», «وقناتان أخريان», «و٣ قنوات أخرى», «و١١ قناة أخرى». */
export function moreChannels(more: number, lang: string): string {
  if (lang !== 'ar') return `and ${formatNumber(lang, more)} more`;
  if (more === 1) return 'وقناة أخرى';
  if (more === 2) return 'وقناتان أخريان';
  return `و${formatNumber('ar', more)} ${more <= 10 ? 'قنوات' : 'قناة'} أخرى`;
}

/**
 * The channels of a video in one line, the owner first (R11): "A and B", "A and 3 more"; «أ وب», «أ و٣ قنوات أخرى».
 * «و» joins an Arabic word and takes a space before any other.
 */
export function joinedChannelNames(names: readonly string[], lang: string): string {
  const [first = '', second] = names;
  if (second === undefined) return first;
  if (names.length > 2) return `${first} ${moreChannels(names.length - 1, lang)}`;
  return lang === 'ar' ? `${first} و${/^\p{Script=Arabic}/u.test(second) ? '' : ' '}${second}` : `${first} and ${second}`;
}

/** A row of GET …/collaborators, as far as a new list is made from it. */
export interface SavedCollaborator {
  channel: { id: string };
  state: CollaborationState;
  analytics: boolean;
}
/** One change to a video's collaborators, as the tools and the command line take it. */
export type CollaboratorsEdit =
  | { action: 'invite'; channelIds: readonly string[]; analytics?: boolean }
  | { action: 'remove'; channelId: string }
  | { action: 'share_analytics'; channelId: string; analytics: boolean }
  /** The named channels first, in this order; the others keep theirs after them */
  | { action: 'order'; channelIds: readonly string[] };

/**
 * The whole list a Save sends (PUT …/collaborators) after one change: the open rows alone hold a place.
 * `missing` names a channel the change is about that has no open row.
 */
export function editCollaborators(rows: readonly SavedCollaborator[], edit: CollaboratorsEdit): { collaborators: Array<{ channelId: string; analytics: boolean }> } | { missing: string } {
  const open = rows.filter((row) => row.state === 'waiting' || row.state === 'accepted').map((row) => ({ channelId: row.channel.id, analytics: row.analytics }));
  const named = 'channelId' in edit ? [edit.channelId] : [...new Set(edit.channelIds)];
  const has = (id: string) => open.some((row) => row.channelId === id);
  if (edit.action === 'invite') return { collaborators: [...open, ...named.filter((id) => !has(id)).map((channelId) => ({ channelId, analytics: edit.analytics === true }))] };
  const missing = named.find((id) => !has(id));
  if (missing !== undefined) return { missing };
  switch (edit.action) {
    case 'remove':
      return { collaborators: open.filter((row) => row.channelId !== edit.channelId) };
    case 'share_analytics':
      return { collaborators: open.map((row) => (row.channelId === edit.channelId ? { ...row, analytics: edit.analytics } : row)) };
    case 'order':
      return { collaborators: [...named.map((id) => open.find((row) => row.channelId === id)!), ...open.filter((row) => !named.includes(row.channelId))] };
  }
}
