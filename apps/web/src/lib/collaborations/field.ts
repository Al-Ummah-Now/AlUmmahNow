import type { CollaborationState } from '@al-ummah/shared-types';
import { channelOwnName } from '@/lib/channel-name';
import { collaborationTexts } from '@/components/collaborations/strings';
import type { CreditChannel } from './credit';

/** A channel as the collaboration endpoints name it. */
export interface WireChannel {
  id: string;
  /** Empty when the channel is gone or hidden */
  name: string;
  nameLocalized?: Record<string, string>;
  handle?: string;
  avatarUrl?: string;
}

/** What a row of the Collaborators field shows. `new` and `refused` exist only in the form. */
export type RowState = 'new' | 'refused' | 'waiting' | 'accepted' | 'declined' | 'expired' | 'withdrawn';

export interface CollaboratorRow {
  channel: CreditChannel & { id: string };
  state: RowState;
  /** The channel's owner and admins may see this video's analytics */
  analytics: boolean;
  /** Only once the invitation is saved */
  link?: string;
}

export const toCreditChannel = (channel: WireChannel, lang: string) => ({
  id: channel.id, name: channelOwnName(channel, lang) || collaborationTexts(lang).goneChannel, handle: channel.handle, avatarUrl: channel.avatarUrl,
});

/** The states the field shows; a removed or cancelled row is no longer on the video. */
export function rowState(state: CollaborationState): RowState | null {
  return state === 'waiting' || state === 'accepted' || state === 'declined' || state === 'expired' || state === 'withdrawn' ? state : null;
}

/** Rows that hold a place on the video: a closed or refused one does not. */
export const holdsPlace = (row: CollaboratorRow) => row.state === 'new' || row.state === 'waiting' || row.state === 'accepted';

export function moveRow<T>(rows: readonly T[], from: number, to: number): T[] {
  if (from < 0 || from >= rows.length || to < 0 || to >= rows.length) return [...rows];
  const next = [...rows];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}

/** What Save sends: the whole list in order. A closed row that was not invited again is left out. */
export const saveList = (rows: readonly CollaboratorRow[]) => rows.filter(holdsPlace).map((row) => ({ channelId: row.channel.id, analytics: row.analytics }));

/** Whether Save would change nothing. A closed or refused row is not sent, so it never counts. */
export const sameRows = (a: readonly CollaboratorRow[], b: readonly CollaboratorRow[]) => {
  const [left, right] = [saveList(a), saveList(b)];
  return left.length === right.length && left.every((row, i) => row.channelId === right[i].channelId && row.analytics === right[i].analytics);
};

/** The saved list, then the channels that could not be invited: marked until the person removes them. */
export const withRefused = (saved: readonly CollaboratorRow[], sent: readonly CollaboratorRow[], refused: ReadonlySet<string>): CollaboratorRow[] => [
  // One row per channel: its older closed invitation gives way to the refusal
  ...saved.filter((row) => !refused.has(row.channel.id)),
  ...sent.filter((row) => refused.has(row.channel.id)).map((row) => ({ ...row, state: 'refused' as const })),
];

/** Open rows first, in the owner's order: a closed or refused one has no place among what viewers see. */
export const openFirst = (rows: readonly CollaboratorRow[]) => [...rows.filter(holdsPlace), ...rows.filter((row) => !holdsPlace(row))];
