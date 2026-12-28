'use client';

/**
 * Collaboration calls from the browser to api-videos (docs/features/collaborations.md). Each throws a
 * CollaborationError with the API's code, so a screen can show its own words.
 */
import type { CollaborationAudience, CollaborationItemKind, CollaborationState, PlaybackSourceView } from '@al-ummah/shared-types';
import { apiErrorMessage } from '@/lib/brand';
import { reportError } from '@/lib/errors/reporter';
import { getClientAuthHeaders } from '@/lib/auth/client-token';
import { getApiUrl } from '@/lib/runtime-config';
import { logger } from '@/lib/logger-client';
import { saveList, type CollaboratorRow, type WireChannel } from './field';

export class CollaborationError extends Error {
  constructor(readonly status: number, readonly code?: string, readonly data?: unknown) {
    super(code ?? `collaborations: ${status}`);
  }
}

async function call<T>(channelId: string, path: string, method: 'GET' | 'POST' | 'PUT' = 'GET', body?: unknown): Promise<T> {
  const auth = await getClientAuthHeaders();
  const res = await fetch(`${getApiUrl()}/api${path}`, {
    method,
    headers: { ...auth, channelId, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store',
  });
  const json = (await res.json().catch(() => null)) as { data?: T; code?: string } | null;
  if (!res.ok || !json?.data) throw new CollaborationError(res.status, json?.code, json?.data);
  return json.data;
}

/** What went wrong, in the API's own words for its code. */
export const collaborationErrorText = (error: unknown, lang: 'en' | 'ar') =>
  error instanceof CollaborationError ? apiErrorMessage(error.code ?? '', error.status, lang) : apiErrorMessage('', 0, lang);

const id = encodeURIComponent;

export interface WireCollaborator {
  id: string;
  channel: WireChannel;
  state: CollaborationState;
  analytics: boolean;
  expiresAt?: string;
  /** Where the invitation opens; only a saved, waiting one has it */
  link?: string;
}
export interface VideoCollaborators {
  collaborators: WireCollaborator[];
  limit: number;
  revision: string;
  refused?: { channelId: string; code: 'cannot_invite' }[];
}
/** A video, or the recording of a stream that has ended */
export interface CollaborationTarget { id: string; kind: CollaborationItemKind }
const collaboratorsPath = (item: CollaborationTarget) => `/${item.kind === 'stream' ? 'live-streams' : 'videos'}/${id(item.id)}/collaborators`;
export const getItemCollaborators = (channelId: string, item: CollaborationTarget) => call<VideoCollaborators>(channelId, collaboratorsPath(item));
export const saveItemCollaborators = (channelId: string, item: CollaborationTarget, body: { revision: string; collaborators: { channelId: string; analytics: boolean }[] }) =>
  call<VideoCollaborators>(channelId, collaboratorsPath(item), 'PUT', body);

export type InviteOutcome = 'invited' | 'refused' | 'failed';
const INVITE_WAITS_MS = [1_000, 3_000, 8_000];

/**
 * Invites the channels picked while uploading, once the video has a record. Never blocks or fails the upload:
 * tried again while the API can't be reached or the list changed, then the page says so and the failure is reported.
 */
export async function inviteCollaborators(channelId: string, videoId: string, rows: readonly CollaboratorRow[], waits: readonly number[] = INVITE_WAITS_MS): Promise<InviteOutcome> {
  const item = { id: videoId, kind: 'video' as const };
  for (let attempt = 0; ; attempt++) {
    try {
      const { revision } = await getItemCollaborators(channelId, item);
      const saved = await saveItemCollaborators(channelId, item, { revision, collaborators: saveList(rows) });
      return saved.refused?.length ? 'refused' : 'invited';
    } catch (error) {
      const passing = !(error instanceof CollaborationError) || error.status >= 500 || error.code === 'changed_elsewhere';
      if (passing && attempt < waits.length) {
        await new Promise((resolve) => setTimeout(resolve, waits[attempt]));
        continue;
      }
      logger.warn('[collaborations] The upload’s collaborators were not invited', { videoId, error });
      reportError(error instanceof Error ? error : new Error(String(error)), { extra: { action: 'collaborators.invite', videoId } });
      return 'failed';
    }
  }
}

export type CollaborationView = 'invitations' | 'joined';
export interface Collaboration {
  id: string;
  state: CollaborationState;
  /** The invited channel */
  channel: WireChannel;
  ownerChannel: WireChannel;
  /** Missing while the video can't be shown: the row says so in neutral words */
  item?: { id: string; kind: CollaborationItemKind; title: string; titleLocalized?: Record<string, string>; thumbnailUrl?: string; isShort?: boolean; scheduledFor?: string };
  analytics: boolean;
  canAnswer: boolean;
  expiresAt?: string;
  answeredAt?: string;
}
export interface CollaborationPage { items: Collaboration[]; cursor: string | null; waiting: number }
export const getCollaborations = (channelId: string, view: CollaborationView, cursor?: string) =>
  call<CollaborationPage>(channelId, `/channels/${id(channelId)}/collaborations?view=${view}${cursor ? `&cursor=${id(cursor)}` : ''}`);
export const getCollaboration = (channelId: string, collaborationId: string) => call<Collaboration>(channelId, `/collaborations/${id(collaborationId)}`);
export const answerCollaboration = (channelId: string, collaborationId: string, action: 'accept' | 'decline' | 'withdraw', refuseChannel = false) =>
  call<Collaboration>(channelId, `/collaborations/${id(collaborationId)}/${action}`, 'POST', refuseChannel ? { refuseChannel } : {});

export interface CollaborationPreview {
  id: string;
  playUrl?: string;
  thumbnailUrl?: string;
  duration?: number;
  sources: PlaybackSourceView[];
  captions?: { language: string; label: string; labelLocalized?: Record<string, string>; isDefault: boolean; url: string }[];
}
export const getCollaborationPreview = (channelId: string, collaborationId: string) => call<CollaborationPreview>(channelId, `/collaborations/${id(collaborationId)}/preview`);

/** One caption track as an address the player can load: the API's own needs the person's token. */
export async function getPreviewCaptions(channelId: string, path: string): Promise<string> {
  const res = await fetch(`${getApiUrl()}${path}`, { headers: { ...(await getClientAuthHeaders()), channelId }, cache: 'no-store' });
  if (!res.ok) throw new CollaborationError(res.status);
  return URL.createObjectURL(new Blob([await res.text()], { type: 'text/vtt' }));
}

export interface CollaborationSettings {
  showInTabs: boolean;
  whoCanInvite: CollaborationAudience;
  refusedChannels: WireChannel[];
  refusedCursor: string | null;
}
export const getCollaborationSettings = (channelId: string, refusedCursor?: string) =>
  call<CollaborationSettings>(channelId, `/channels/${id(channelId)}/collaboration-settings${refusedCursor ? `?refusedCursor=${id(refusedCursor)}` : ''}`);
/** Ids one save takes */
const ALLOW_BATCH = 50;
export async function saveCollaborationSettings(channelId: string, body: { showInTabs?: boolean; whoCanInvite?: CollaborationAudience; allowChannels?: string[] }): Promise<CollaborationSettings> {
  const { allowChannels = [], ...rest } = body;
  const put = (part: typeof body) => call<CollaborationSettings>(channelId, `/channels/${id(channelId)}/collaboration-settings`, 'PUT', part);
  let answer = await put({ ...rest, ...(allowChannels.length ? { allowChannels: allowChannels.slice(0, ALLOW_BATCH) } : {}) });
  for (let from = ALLOW_BATCH; from < allowChannels.length; from += ALLOW_BATCH) answer = await put({ allowChannels: allowChannels.slice(from, from + ALLOW_BATCH) });
  return answer;
}
