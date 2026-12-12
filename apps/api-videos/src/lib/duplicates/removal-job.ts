import {
  classifyVideoFormat, featureGate, isVideoOpenToAnyone, isVideoPubliclyVisible, videoVisibility,
  type AdminJob, type DuplicateErrorCode, type DuplicateGroup,
} from '@al-ummah/shared-types';
import type { JobOutcome } from '../admin/jobs';
import { getDeletion } from '../admin/deletions';
import { deleteVideo, restoreVideo, type AdminServiceEnv } from '../admin/service';
import { canOnVideo } from '../channelAccess';
import { channelPlaylistIds } from '../channelPlaylists';
import R2Repository from '../r2Repo';
import { restorableUntilOf, restoreDeletedVideo, softDeleteVideo } from '../videoTrash';
import { matchDuplicateEvidence, type DuplicateEvidence } from './evidence';
import { eligibleDuplicateVideo, removeDuplicateEvidence, type EvidenceVideo } from './index-evidence';
import { duplicateGroupVideoIds, readDuplicateGroup, type DuplicateActor } from './groups';
import { duplicateActorMayWork, type DuplicateJobEnv } from './jobs';
import { DuplicateVideoBusy, withDuplicateVideoLeases } from './leases';
import { reverseDuplicatePlaylistTransfers, transferDuplicatePlaylist } from './playlist-transfer';
import { duplicateChannelRole, readDuplicateChannel } from './access';
import { reverseDuplicateMetadata, transferDuplicateMetadata } from './metadata-transfer';

export const DUPLICATE_REMOVE = 'duplicates.remove';
export const DUPLICATE_BULK_REMOVE = 'duplicates.bulk-remove';
export const DUPLICATE_RESTORE = 'duplicates.restore';

export interface RemovalEnv extends DuplicateJobEnv {
  subtitles?: R2Bucket;
}

export interface RemovalSelection {
  videoId: string;
  keeperId: string;
  channelId: string;
  exactOnly: boolean;
  groupId: string;
  revision: string;
}

export interface RemovalRow {
  video_id: string;
  keeper_id: string;
  channel_id: string;
  job_id: string;
  state: 'pending' | 'removed' | 'restoring' | 'restored' | 'purged';
  journal_json: string;
  removed_at: string | null;
  restorable_until: string | null;
  public_redirect: number;
}

interface RemovalJournal {
  date: string;
  afterPlaylist?: string;
  metadataCopied?: boolean;
  remainingRevision?: string;
  staff: boolean;
}

const selected = (value: unknown): value is RemovalSelection => {
  const candidate = value as Partial<RemovalSelection> | null;
  return !!candidate && typeof candidate.videoId === 'string' && typeof candidate.keeperId === 'string' &&
    candidate.videoId !== candidate.keeperId && typeof candidate.channelId === 'string' && typeof candidate.exactOnly === 'boolean' &&
    typeof candidate.groupId === 'string' && typeof candidate.revision === 'string';
};

export const readRemoval = (env: DuplicateJobEnv, videoId: string) => env.SEARCH_DB.prepare(`
  SELECT video_id, keeper_id, channel_id, job_id, state, journal_json, removed_at, restorable_until, public_redirect
  FROM duplicate_removals WHERE video_id = ?
`).bind(videoId).first<RemovalRow>();

function fail(code: DuplicateErrorCode, processed = 0): JobOutcome {
  return { done: true, result: { code, processed } };
}

export function keeperCoversDuplicate(source: EvidenceVideo, keeper: EvidenceVideo): boolean {
  const level = { private: 0, unlisted: 1, public: 2 };
  const audience = (video: EvidenceVideo) => isVideoOpenToAnyone(video) ? level[videoVisibility(video)] : 0;
  if (audience(keeper) < audience(source)) return false;
  if (!source.ageRestricted && keeper.ageRestricted) return false;
  return source.channelId === keeper.channelId;
}

async function directMatch(env: RemovalEnv, move: RemovalSelection) {
  const { results } = await env.SEARCH_DB.prepare(
    'SELECT video_id, evidence_json FROM duplicate_evidence WHERE video_id IN (?, ?) AND channel_id = ?',
  ).bind(move.videoId, move.keeperId, move.channelId).all<{ video_id: string; evidence_json: string }>();
  if (results.length !== 2) return false;
  const match = matchDuplicateEvidence(...results.map((row) => JSON.parse(row.evidence_json) as DuplicateEvidence) as [DuplicateEvidence, DuplicateEvidence]);
  return !!match && (!move.exactOnly || match.confidence === 'exact');
}

export async function removalSelectionError(
  env: RemovalEnv, actor: DuplicateActor, move: RemovalSelection, reviewed?: DuplicateGroup | null,
): Promise<'stale_revision' | 'ineligible_selection' | null> {
  const group = reviewed === undefined ? await readDuplicateGroup(env, actor, move.groupId, false) : reviewed;
  if (!group || group.crossChannel || group.channels[0]?.id !== move.channelId) return 'ineligible_selection';
  if (group.revision !== move.revision) return 'stale_revision';
  if (group.pinnedKeeperId && group.pinnedKeeperId !== move.keeperId) return 'ineligible_selection';
  const matches = group.matches.some(({ leftId, rightId, confidence }) =>
    (!move.exactOnly || confidence === 'exact') &&
      ((leftId === move.videoId && rightId === move.keeperId) || (rightId === move.videoId && leftId === move.keeperId)));
  return matches && group.members.some(({ id, canRemove }) => id === move.videoId && canRemove) ? null : 'ineligible_selection';
}

function videoMayAlias(video: EvidenceVideo) {
  return isVideoPubliclyVisible(video) && !video.ageRestricted && eligibleDuplicateVideo(video);
}

export async function runDuplicateRemovalStep(env: RemovalEnv, job: AdminJob): Promise<JobOutcome> {
  if (!(await featureGate(env, 'duplicates')).on) {
    return { done: false, params: job.params, result: job.result ?? {}, delaySeconds: 300, note: 'Feature is disabled' };
  }
  if (!(await duplicateActorMayWork(env, job.actorId))) return fail('forbidden');
  const selections = job.params.selections;
  if (!Array.isArray(selections) || !selections.every(selected)) return fail('invalid_request');
  const processed = Number(job.result?.processed ?? 0);
  const move = selections[processed];
  if (!move) return { done: true, result: { processed, total: selections.length } };
  const staff = job.params.staff === true;
  const actor = { id: job.actorId, staff, staffMayRemove: staff };
  const next = (count: number, nextSelections = selections) => ({
    done: false as const, params: { ...job.params, selections: nextSelections }, result: { processed: count, total: selections.length },
  });
  const advance = (revision?: string) => next(processed + 1, revision ? selections.map((selection, index) =>
    index > processed && selection.groupId === move.groupId ? { ...selection, revision } : selection) : selections);
  try {
    const members = await duplicateGroupVideoIds(env, move.groupId);
    return await withDuplicateVideoLeases(env.SEARCH_DB, [...members, move.videoId, move.keeperId], async (lease) => {
      const repo = new R2Repository<EvidenceVideo>(env.videos);
      const db = env.SEARCH_DB;
      const row = await readRemoval(env, move.videoId);
      if (row?.job_id === job.id && row.state === 'removed') {
        return advance((JSON.parse(row.journal_json) as RemovalJournal).remainingRevision);
      }
      if (row && row.job_id !== job.id && row.state !== 'restored') return fail('ineligible_selection', processed);

      const compensate = async (code: DuplicateErrorCode) => {
        if (row?.job_id === job.id && row.state === 'pending') {
          await reverseDuplicatePlaylistTransfers(env, move.videoId, move.channelId);
          await reverseDuplicateMetadata(env, move.videoId, move.keeperId);
          await db.batch([
            db.prepare('DELETE FROM duplicate_playlist_journal WHERE video_id = ?').bind(move.videoId),
            db.prepare('DELETE FROM duplicate_metadata_journal WHERE video_id = ?').bind(move.videoId),
            db.prepare('DELETE FROM duplicate_removals WHERE video_id = ? AND job_id = ?').bind(move.videoId, job.id),
          ]);
        }
        return fail(code, processed);
      };
      const [source, keeper] = await Promise.all([repo.getObject(move.videoId), repo.getObject(move.keeperId)]);
      if (!source || !keeper || source.channelId !== move.channelId || keeper.channelId !== move.channelId ||
        !(await readDuplicateChannel(env, move.channelId))) return compensate('not_found');
      if (!staff && !(await canOnVideo(env, source, job.actorId, 'video.delete'))) return compensate('forbidden');
      if (!staff && job.kind === DUPLICATE_BULK_REMOVE) {
        const role = await duplicateChannelRole(env, move.channelId, job.actorId);
        if (role !== 'owner' && role !== 'admin') return compensate('forbidden');
      }
      const journal = row?.job_id === job.id
        ? JSON.parse(row.journal_json) as RemovalJournal : { date: new Date().toISOString(), staff };
      const finishedRemoval = row?.job_id === job.id && source.isDeleted === true && (
        staff ? (source as { adminDeletion?: { reason?: string } }).adminDeletion?.reason === 'Duplicate job ' + job.id
          : (source as { ownerDeletion?: { at?: string } }).ownerDeletion?.at === journal.date
      );
      if (!finishedRemoval) {
        if (!eligibleDuplicateVideo(source) || !eligibleDuplicateVideo(keeper) ||
            !keeperCoversDuplicate(source, keeper) || !(await directMatch(env, move))) {
          return compensate('ineligible_selection');
        }
        const selectionError = await removalSelectionError(env, actor, move);
        if (selectionError) return compensate(selectionError);
      }
      if (!row || row.state === 'restored') {
        await db.prepare(`
          INSERT INTO duplicate_removals(video_id, keeper_id, channel_id, job_id, state, journal_json, public_redirect)
          VALUES (?, ?, ?, ?, 'pending', ?, ?)
          ON CONFLICT(video_id) DO UPDATE SET keeper_id = excluded.keeper_id, channel_id = excluded.channel_id,
            job_id = excluded.job_id, state = excluded.state, journal_json = excluded.journal_json,
            removed_at = NULL, restorable_until = NULL, public_redirect = excluded.public_redirect
          WHERE duplicate_removals.state = 'restored'
        `).bind(
          source.id, keeper.id, move.channelId, job.id, JSON.stringify(journal),
          Number(videoMayAlias(source) && videoMayAlias(keeper)),
        ).run();
      }
      if (!finishedRemoval) {
        const playlists = await channelPlaylistIds(env, move.channelId);
        const playlistId = playlists.find((id) => id > (journal.afterPlaylist ?? ''));
        if (playlistId) {
          if (!(await lease.renew())) throw new DuplicateVideoBusy();
          await transferDuplicatePlaylist(env, playlistId, move.channelId, source.id, keeper.id);
          journal.afterPlaylist = playlistId;
          await db.prepare('UPDATE duplicate_removals SET journal_json = ? WHERE video_id = ? AND job_id = ?')
            .bind(JSON.stringify(journal), move.videoId, job.id).run();
          return next(processed);
        }
        if (!journal.metadataCopied) {
          if (!(await lease.renew())) throw new DuplicateVideoBusy();
          await transferDuplicateMetadata(env, source, keeper);
          journal.metadataCopied = true;
          await db.prepare('UPDATE duplicate_removals SET journal_json = ? WHERE video_id = ? AND job_id = ?')
            .bind(JSON.stringify(journal), move.videoId, job.id).run();
          return next(processed);
        }
        // Compare live audience again before the reversible deletion starts.
        await lease.assert();
        const current = await repo.getObject(keeper.id);
        if (!current || !eligibleDuplicateVideo(current) || !keeperCoversDuplicate(source, current)) return compensate('ineligible_selection');
        if (selections.slice(processed + 1).some(({ groupId }) => groupId === move.groupId)) {
          // Record the revision expected after our own deletion before changing the video.
          // A queue retry can then advance without accepting someone else's intervening edit.
          journal.remainingRevision = (await readDuplicateGroup(env, actor, move.groupId, false, move.videoId))?.revision;
          await db.prepare('UPDATE duplicate_removals SET journal_json = ? WHERE video_id = ? AND job_id = ?')
            .bind(JSON.stringify(journal), move.videoId, job.id).run();
        }
        const selectionError = await removalSelectionError(env, actor, move);
        if (selectionError) return compensate(selectionError);
        await lease.assert();
        if (staff) await deleteVideo(env as unknown as AdminServiceEnv, source.id, job.actorId, 'Duplicate job ' + job.id, lease);
        else await softDeleteVideo(env as unknown as AdminServiceEnv, source.id, job.actorId, Date.parse(journal.date), lease);
      }
      const deletion = await getDeletion(db, 'video', source.id);
      if (!deletion) throw new Error('Duplicate trash entry did not persist');
      await removeDuplicateEvidence(db, source.id);
      await db.prepare(`
        UPDATE duplicate_removals SET state = 'removed', removed_at = ?, restorable_until = ?, journal_json = ?
        WHERE video_id = ? AND job_id = ?
      `).bind(deletion.deletedAt, restorableUntilOf(deletion.deletedAt), JSON.stringify(journal), source.id, job.id).run();
      return advance(journal.remainingRevision);
    });
  } catch (error) {
    if (error instanceof DuplicateVideoBusy) return { later: 2 };
    throw error;
  }
}

export async function finishDuplicateRestore(env: RemovalEnv, videoId: string): Promise<void> {
  const row = await readRemoval(env, videoId);
  if (!row || row.state === 'restored' || row.state === 'purged') return;
  await env.SEARCH_DB.prepare(`
    UPDATE duplicate_removals SET state = 'restoring', public_redirect = 0 WHERE video_id = ?
  `).bind(videoId).run();
  await reverseDuplicatePlaylistTransfers(env, videoId, row.channel_id);
  await reverseDuplicateMetadata(env, videoId, row.keeper_id);
  await env.SEARCH_DB.batch([
    env.SEARCH_DB.prepare("UPDATE duplicate_removals SET state = 'restored', journal_json = '{}' WHERE video_id = ?").bind(videoId),
    env.SEARCH_DB.prepare('DELETE FROM duplicate_playlist_journal WHERE video_id = ?').bind(videoId),
    env.SEARCH_DB.prepare('DELETE FROM duplicate_metadata_journal WHERE video_id = ?').bind(videoId),
  ]);
}

export async function runDuplicateRestoreStep(env: RemovalEnv, job: AdminJob): Promise<JobOutcome> {
  if (!(await duplicateActorMayWork(env, job.actorId))) return fail('forbidden');
  const videoId = typeof job.params.videoId === 'string' ? job.params.videoId : '';
  const row = await readRemoval(env, videoId);
  if (!row) return fail('not_found');
  try {
    return await withDuplicateVideoLeases(env.SEARCH_DB, [videoId, row.keeper_id], async (lease) => {
      const video = await new R2Repository<EvidenceVideo>(env.videos).getObject(videoId);
      if (!video) return fail('restore_window_expired');
      if (video.channelId !== row.channel_id) return fail('not_found');
      const staff = job.params.staff === true;
      if (!staff && !(await canOnVideo(env, video, job.actorId, 'video.delete'))) return fail('forbidden');
      if (!staff && (video as { adminDeletion?: unknown }).adminDeletion) return fail('deleted_by_admin');
      const deletion = await getDeletion(env.SEARCH_DB, 'video', videoId);
      if (video.isDeleted) {
        if (!deletion || deletion.purgeStartedAt || Date.now() >= Date.parse(restorableUntilOf(deletion.deletedAt))) {
          return fail('restore_window_expired');
        }
        await lease.assert();
        if (staff) await restoreVideo(env as unknown as AdminServiceEnv, videoId, lease);
        else await restoreDeletedVideo(env as unknown as AdminServiceEnv, video, job.actorId, Date.now(), lease);
      }
      await finishDuplicateRestore(env, videoId);
      return { done: true, result: { processed: 1, total: 1 } };
    });
  } catch (error) {
    if (error instanceof DuplicateVideoBusy) return { later: 2 };
    throw error;
  }
}

export async function resolveDuplicateRedirect(env: RemovalEnv, videoId: string) {
  const seen = new Set([videoId]);
  const repo = new R2Repository<EvidenceVideo>(env.videos);
  let source = videoId;
  let channelId: string | undefined;
  let permanent = true;
  for (let hop = 0; hop < 8; hop++) {
    const row = await readRemoval(env, source);
    if (!row || !row.public_redirect || !['removed', 'purged'].includes(row.state) || seen.has(row.keeper_id)) return null;
    channelId ??= row.channel_id;
    if (row.channel_id !== channelId) return null;
    permanent &&= row.state === 'purged';
    if (row.state === 'removed') {
      const original = await repo.getObject(source);
      if (!original?.isDeleted || original.channelId !== channelId || original.csamTakedown) return null;
    }
    const keeper = await repo.getObject(row.keeper_id);
    if (keeper && keeper.channelId !== channelId) return null;
    if (keeper && videoMayAlias(keeper) && await readDuplicateChannel(env, channelId)) {
      return { targetId: keeper.id, format: classifyVideoFormat(keeper).format, permanent };
    }
    seen.add(row.keeper_id);
    source = row.keeper_id;
  }
  return null;
}

export async function finalizeDuplicatePurge(env: RemovalEnv, videoId: string, keepAlias: boolean): Promise<void> {
  const db = env.SEARCH_DB;
  if (!db) return;
  await removeDuplicateEvidence(db, videoId);
  await db.batch([
    keepAlias
      ? db.prepare("UPDATE duplicate_removals SET state = 'purged', journal_json = '{}' WHERE video_id = ? AND state = 'removed'").bind(videoId)
      : db.prepare('DELETE FROM duplicate_removals WHERE video_id = ?').bind(videoId),
    db.prepare('DELETE FROM duplicate_playlist_journal WHERE video_id = ?').bind(videoId),
    db.prepare('DELETE FROM duplicate_metadata_journal WHERE video_id = ?').bind(videoId),
    db.prepare("UPDATE duplicate_removals SET public_redirect = 0 WHERE keeper_id = ? AND NOT EXISTS (SELECT 1 FROM duplicate_removals WHERE video_id = ? AND state = 'purged' AND public_redirect = 1)").bind(videoId, videoId),
    db.prepare('DELETE FROM duplicate_pair_decisions WHERE left_id = ?').bind(videoId),
    db.prepare('DELETE FROM duplicate_pair_decisions WHERE right_id = ?').bind(videoId),
  ]);
}
