/**
 * A moderator's decision that took a video down, noted for the channels credited on it (AUN-958, R24). The
 * notes are sent as notices by api-videos' 5-minute sweep (lib/collaborationNotices.ts there), which retries and reports.
 */
import { featureGate, tellCollaboratorsStatement, type SearchDb } from '@al-ummah/shared-types';

/**
 * Every report the decision closed carries the same `takenDownAt`, the moment the video was hidden, so
 * however many arrive, and however often, each channel is told once. Throws: the message is tried again.
 */
export async function noteTakenDown(env: { SEARCH_DB?: unknown }, payload: { entityType: string; entityId: string; moderatorId?: string; takenDownAt?: string }): Promise<void> {
  const { entityType, entityId, moderatorId, takenDownAt } = payload;
  if (entityType !== 'video' || !takenDownAt || !env.SEARCH_DB || !(await featureGate(env as never, 'collaborations')).on) return;
  await tellCollaboratorsStatement(env.SEARCH_DB as SearchDb, 'video', entityId, 'taken_down', { id: `taken-down:${entityId}:${takenDownAt}`, actorId: moderatorId ?? null, at: Date.parse(takenDownAt) }).run();
}
