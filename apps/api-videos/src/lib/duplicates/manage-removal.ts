import {
  can, type AdminJob, type DuplicateErrorCode, type DuplicateGroup, type DuplicateTrashItem,
} from '@al-ummah/shared-types';
import { getDeletion } from '../admin/deletions';
import { createJob, getJob } from '../admin/jobs';
import { hex, sha256 } from '../attestation/encoding';
import { canOnVideo } from '../channelAccess';
import R2Repository from '../r2Repo';
import { restorableUntilOf } from '../videoTrash';
import { studioMayReadDuplicateJob } from './jobs';
import { duplicateRequestOnce } from './decision-request';
import { duplicateChannelRole, readDuplicateChannel } from './access';
import { readDuplicateGroup, readDuplicateGroups, videoPreview, type DuplicateActor } from './groups';
import type { EvidenceVideo } from './index-evidence';
import { DUPLICATE_BULK_REMOVE, DUPLICATE_REMOVE, DUPLICATE_RESTORE, readRemoval, removalSelectionError, type RemovalEnv, type RemovalRow, type RemovalSelection } from './removal-job';
import { classifyVideoFormat, videoVisibility } from '@al-ummah/shared-types';

export class DuplicateRequestError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 410 | 503, readonly code: DuplicateErrorCode, readonly jobId?: string) {
    super(code);
  }
}

type ChangeKind = typeof DUPLICATE_REMOVE | typeof DUPLICATE_BULK_REMOVE | typeof DUPLICATE_RESTORE;

interface ChangeRequest {
  kind: ChangeKind;
  actor: DuplicateActor;
  targetId: string;
  key: string;
  body: object;
}

async function changeIdentity(request: ChangeRequest) {
  return {
    id: hex(await sha256(JSON.stringify([request.kind, request.actor.id, request.actor.staff, request.targetId, request.key]))),
    requestHash: hex(await sha256(JSON.stringify(request.body))),
  };
}

export async function existingDuplicateChange(env: RemovalEnv, request: ChangeRequest): Promise<AdminJob | null> {
  const { id, requestHash } = await changeIdentity(request);
  const existing = await getJob(env, id);
  if (existing && existing.params.requestHash !== requestHash) throw new DuplicateRequestError(409, 'idempotency_conflict');
  return existing;
}

export async function queueDuplicateChange(env: RemovalEnv, request: ChangeRequest, params: Record<string, unknown>): Promise<AdminJob> {
  const { id, requestHash } = await changeIdentity(request);
  if (!env.ADMIN_JOBS_QUEUE) throw new DuplicateRequestError(503, 'service_unavailable');
  const job = await createJob(env, {
    id, kind: request.kind, targetKind: 'duplicates', targetId: request.targetId, actorId: request.actor.id,
    params: { ...params, requestHash, staff: request.actor.staff },
  });
  if (job.params.requestHash !== requestHash) throw new DuplicateRequestError(409, 'idempotency_conflict');
  return job;
}

function directSelection(
  group: DuplicateGroup, keeperId: string, removeId: string, exactOnly: boolean,
): RemovalSelection | null {
  const keeper = group.members.find(({ id }) => id === keeperId);
  const video = group.members.find(({ id }) => id === removeId);
  if (!video || !keeper || keeper.id === video.id || video.channelId !== keeper.channelId || !video.canRemove) return null;
  const match = group.matches.find(({ leftId, rightId }) =>
    (leftId === video.id && rightId === keeper.id) || (leftId === keeper.id && rightId === video.id));
  if (!match || exactOnly && match.confidence !== 'exact') return null;
  const levels = { private: 0, unlisted: 1, public: 2 };
  if (levels[video.visibility] > levels[keeper.visibility] ||
    (!video.isDraft && !video.scheduledPublishAt && (keeper.isDraft || keeper.scheduledPublishAt))) return null;
  return { videoId: video.id, keeperId: keeper.id, channelId: keeper.channelId, exactOnly, groupId: group.id, revision: group.revision };
}

export async function requestGroupRemoval(
  env: RemovalEnv, actor: DuplicateActor, groupId: string, key: string,
  body: { revision: string; keeperId: string; removeIds: string[] },
): Promise<AdminJob> {
  const group = await readDuplicateGroup(env, actor, groupId, false);
  const request = { kind: DUPLICATE_REMOVE, actor, targetId: groupId, key, body } as const;
  if (!group) {
    const prior = await existingDuplicateChange(env, request);
    if (prior && (actor.staff || await studioMayReadDuplicateJob(env, actor.id, prior))) return prior;
    throw new DuplicateRequestError(404, 'not_found');
  }
  if (group.crossChannel) throw new DuplicateRequestError(403, 'forbidden');
  const existing = await existingDuplicateChange(env, request);
  if (existing) {
    if (!actor.staff && !(await studioMayReadDuplicateJob(env, actor.id, existing))) throw new DuplicateRequestError(404, 'not_found');
    return existing;
  }
  const visibleIds = new Set(group.members.map(({ id }) => id));
  if (!visibleIds.has(body.keeperId) || body.removeIds.some((id) => !visibleIds.has(id))) throw new DuplicateRequestError(404, 'not_found');
  if (group.revision !== body.revision) throw new DuplicateRequestError(409, 'stale_revision');
  if (group.pinnedKeeperId && group.pinnedKeeperId !== body.keeperId) throw new DuplicateRequestError(409, 'ineligible_selection');
  if (new Set(body.removeIds).size !== body.removeIds.length) throw new DuplicateRequestError(400, 'invalid_request');
  if (group.members.some((member) => body.removeIds.includes(member.id) && !member.canRemove)) throw new DuplicateRequestError(403, 'forbidden');
  const selections = body.removeIds.map((id) => directSelection(group, body.keeperId, id, false));
  if (selections.some((selection) => selection === null)) throw new DuplicateRequestError(409, 'ineligible_selection');
  return queueDuplicateChange(env, request, { channelId: group.channels[0].id, selections });
}

interface BulkPreview {
  previewId: string | null;
  groupCount: number;
  videoCount: number;
  expiresAt: string | null;
}

export async function previewDuplicateBulk(
  env: RemovalEnv, actor: DuplicateActor, key: string, channelId?: string,
): Promise<BulkPreview> {
  if (channelId && actor.staff && !(await readDuplicateChannel(env, channelId))) throw new DuplicateRequestError(404, 'not_found');
  if (channelId && !actor.staff) {
    const role = await duplicateChannelRole(env, channelId, actor.id);
    if (!can(role, 'video.view_private')) throw new DuplicateRequestError(404, 'not_found');
    if (role !== 'owner' && role !== 'admin') throw new DuplicateRequestError(403, 'forbidden');
  }
  if (actor.staff && !actor.staffMayRemove) throw new DuplicateRequestError(403, 'forbidden');
  const id = hex(await sha256(JSON.stringify(['duplicates-preview', actor.id, actor.staff, key])));
  const scope = JSON.stringify([actor.staff, channelId ?? null]);
  return duplicateRequestOnce(env, actor, ['bulk-preview'], key, { channelId }, async () =>
    createDuplicateBulkPreview(env, actor, id, scope, channelId));
}

async function createDuplicateBulkPreview(
  env: RemovalEnv, actor: DuplicateActor, id: string, scope: string, channelId?: string,
): Promise<BulkPreview> {
  const removals: RemovalSelection[] = [];
  const reserved = new Set<string>();
  const keepers = new Set<string>();
  let groupCount = 0;
  let cursor: string | undefined;
  do {
    const page = await readDuplicateGroups(env, actor, { channelId, confidence: 'exact', cursor, limit: 8 });
    if (!page) throw new DuplicateRequestError(503, 'service_unavailable');
    for (const summary of page.items) {
      const channel = summary.channels[0].id;
      if (!actor.staff) {
        const role = await duplicateChannelRole(env, channel, actor.id);
        if (role !== 'owner' && role !== 'admin') continue;
      }
      const group = await readDuplicateGroup(env, actor, summary.id, false);
      if (!group) continue;
      const keeperId = group.pinnedKeeperId ?? group.suggestedKeeperId;
      if (reserved.has(keeperId)) continue;
      const selections = group.members
        .filter(({ id }) => !reserved.has(id) && !keepers.has(id))
        .map(({ id }) => directSelection(group, keeperId, id, true))
        .filter((selection) => selection !== null);
      if (!selections.length) continue;
      keepers.add(keeperId);
      for (const selection of selections) reserved.add(selection.videoId);
      removals.push(...selections);
      groupCount++;
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  const view: BulkPreview = {
    previewId: removals.length ? id : null, groupCount, videoCount: removals.length,
    expiresAt: removals.length ? expiresAt : null,
  };
  await env.SEARCH_DB.prepare(`
    INSERT INTO duplicate_bulk_previews (id, actor_id, scope_key, selection_json, expires_at)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING
  `).bind(id, actor.id, scope, JSON.stringify({ view, removals, channelId }), expiresAt).run();
  return view;
}

export async function requestDuplicateBulk(env: RemovalEnv, actor: DuplicateActor, key: string, previewId: string) {
  const request = { kind: DUPLICATE_BULK_REMOVE, actor, targetId: previewId, key, body: { previewId } } as const;
  const existing = await existingDuplicateChange(env, request);
  if (existing) {
    if (!actor.staff && !(await studioMayReadDuplicateJob(env, actor.id, existing))) throw new DuplicateRequestError(404, 'not_found');
    return existing;
  }
  const row = await env.SEARCH_DB.prepare(
    'SELECT scope_key, selection_json, expires_at FROM duplicate_bulk_previews WHERE id = ? AND actor_id = ?',
  ).bind(previewId, actor.id).first<{ scope_key: string; selection_json: string; expires_at: string }>();
  if (!row || JSON.parse(row.scope_key)[0] !== actor.staff) throw new DuplicateRequestError(404, 'not_found');
  if (Date.now() >= Date.parse(row.expires_at)) throw new DuplicateRequestError(410, 'preview_expired');
  const { removals, channelId } = JSON.parse(row.selection_json) as { removals: RemovalSelection[]; channelId?: string };
  if (!removals.length) throw new DuplicateRequestError(409, 'ineligible_selection');
  for (const id of new Set(removals.map((selection) => selection.channelId))) {
    if (actor.staff) {
      if (!(await readDuplicateChannel(env, id))) throw new DuplicateRequestError(404, 'not_found');
    } else {
      const role = await duplicateChannelRole(env, id, actor.id);
      if (!can(role, 'video.view_private')) throw new DuplicateRequestError(404, 'not_found');
      if (role !== 'owner' && role !== 'admin') throw new DuplicateRequestError(403, 'forbidden');
    }
  }
  const groups = new Map<string, DuplicateGroup | null>();
  for (const selection of removals) {
    if (!groups.has(selection.groupId)) groups.set(selection.groupId, await readDuplicateGroup(env, actor, selection.groupId, false));
    const error = await removalSelectionError(env, actor, selection, groups.get(selection.groupId));
    if (error) throw new DuplicateRequestError(409, error);
  }
  return queueDuplicateChange(env, request, { channelId, selections: removals });
}

export async function requestDuplicateRestore(env: RemovalEnv, actor: DuplicateActor, key: string, videoId: string) {
  const row = await readRemoval(env, videoId);
  const video = await new R2Repository<EvidenceVideo>(env.videos).getObject(videoId);
  if (!row || video && video.channelId !== row.channel_id) throw new DuplicateRequestError(404, 'not_found');
  const role = !actor.staff ? await duplicateChannelRole(env, row.channel_id, actor.id) : null;
  if (!actor.staff && !can(role, 'video.view_private')) throw new DuplicateRequestError(404, 'not_found');
  if (!actor.staff && video && !(await canOnVideo(env, video, actor.id, 'video.delete'))) throw new DuplicateRequestError(403, 'forbidden');
  if (!actor.staff && video && (video as { adminDeletion?: unknown }).adminDeletion) throw new DuplicateRequestError(403, 'deleted_by_admin');
  const request = { kind: DUPLICATE_RESTORE, actor, targetId: videoId, key, body: {} } as const;
  const existing = await existingDuplicateChange(env, request);
  if (existing) {
    if (!actor.staff && !(await studioMayReadDuplicateJob(env, actor.id, existing))) throw new DuplicateRequestError(404, 'not_found');
    return existing;
  }
  if (row.state === 'restored' || video && !video.isDeleted) throw new DuplicateRequestError(409, 'not_deleted');
  const deletion = await getDeletion(env.SEARCH_DB, 'video', videoId);
  if (!video || !deletion || deletion.purgeStartedAt || Date.now() >= Date.parse(restorableUntilOf(deletion.deletedAt))) {
    throw new DuplicateRequestError(410, 'restore_window_expired');
  }
  return queueDuplicateChange(env, request, { channelId: row.channel_id, videoId });
}

export async function listDuplicateTrash(
  env: RemovalEnv, actor: DuplicateActor, limit: number, cursor?: string, channelId?: string,
): Promise<{ items: DuplicateTrashItem[]; nextCursor: string | null }> {
  if (channelId && actor.staff && !(await readDuplicateChannel(env, channelId))) throw new DuplicateRequestError(404, 'not_found');
  if (channelId && !actor.staff && !can(await duplicateChannelRole(env, channelId, actor.id), 'video.view_private')) {
    throw new DuplicateRequestError(404, 'not_found');
  }
  const after = cursor?.split('|');
  if (after && (after.length !== 2 || !Number.isFinite(Date.parse(after[0])))) throw new DuplicateRequestError(400, 'invalid_cursor');
  const scope = !actor.staff
    ? `AND (EXISTS (SELECT 1 FROM channel_access WHERE channel_id = d.channel_id AND user_id = ?)
      OR EXISTS (SELECT 1 FROM content_ownership WHERE kind = 'channel' AND id = d.channel_id AND owner_id = ?))` : '';
  const args: unknown[] = [];
  if (!actor.staff) args.push(actor.id, actor.id);
  const pageLimit = Math.min(limit, 25);
  const rows = await env.SEARCH_DB.prepare(`
    SELECT d.* FROM duplicate_removals d WHERE d.state = 'removed'
    ${scope} ${channelId ? 'AND d.channel_id = ?' : ''} ${after ? 'AND (d.removed_at < ? OR (d.removed_at = ? AND d.video_id > ?))' : ''}
    ORDER BY d.removed_at DESC, d.video_id ASC LIMIT ?
  `).bind(...args, ...(channelId ? [channelId] : []), ...(after ? [after[0], ...after] : []), pageLimit + 1).all<RemovalRow>();
  const items: DuplicateTrashItem[] = [];
  const repo = new R2Repository<EvidenceVideo>(env.videos);
  for (const row of rows.results.slice(0, pageLimit)) {
    const [video, keeper, channel, deletion] = await Promise.all([
      repo.getObject(row.video_id), repo.getObject(row.keeper_id), readDuplicateChannel(env, row.channel_id),
      getDeletion(env.SEARCH_DB, 'video', row.video_id),
    ]);
    if (!video || !video.isDeleted || video.channelId !== row.channel_id || !channel || !deletion) continue;
    const canRestore = !deletion.purgeStartedAt && Date.now() < Date.parse(restorableUntilOf(deletion.deletedAt)) &&
      (actor.staff ? actor.staffMayRemove === true : !(video as { adminDeletion?: unknown }).adminDeletion &&
          await canOnVideo(env, video, actor.id, 'video.delete'));
    if (!actor.staff && !canRestore) continue;
    const keeperVisible = keeper && keeper.channelId === row.channel_id && !keeper.isDeleted && !keeper.isHidden;
    items.push({
      video: {
        ...videoPreview(video), channelId: row.channel_id, channelName: channel.name ?? '',
        channelNameEn: channel.nameLocalized?.en ?? null, channelNameAr: channel.nameLocalized?.ar ?? null,
        format: classifyVideoFormat(video).format, sizeBytes: video.fileSize ?? null, views: video.views ?? 0,
        uploadedAt: video.dateCreated, publishedAt: video.publishedAt ?? null, visibility: videoVisibility(video),
        isDraft: !!video.isDraft, scheduledPublishAt: video.scheduledPublishDate ?? null,
        hasChapters: !!video.chapters?.chapters?.length, canRemove: false,
        captionLanguages: video.subtitleLanguages ?? [], playlists: [],
      },
      keeperId: row.keeper_id, keeperTitle: keeperVisible ? keeper.title : null,
      keeperTitleEn: keeperVisible ? keeper.titleLocalized?.en ?? null : null,
      keeperTitleAr: keeperVisible ? keeper.titleLocalized?.ar ?? null : null, keeperDeleted: !keeperVisible,
      removedAt: deletion.deletedAt, restorableUntil: restorableUntilOf(deletion.deletedAt), canRestore,
    });
  }
  const last = rows.results[pageLimit - 1];
  return { items, nextCursor: rows.results.length > pageLimit ? last.removed_at + '|' + last.video_id : null };
}
