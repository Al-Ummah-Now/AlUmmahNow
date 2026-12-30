import './zod-setup';
import * as z from 'zod';

const identifier = z.string().min(1);
const timestamp = z.iso.datetime({ offset: true });
const count = z.number().int().nonnegative();

export const duplicateConfidenceSchema = z.enum(['exact', 'likely', 'possible']);
export const duplicateSignalSchema = z.enum([
  'content_hash', 'import_source', 'upload_fingerprint', 'title_duration',
  'thumbnail_duration', 'keyframe_duration', 'rendition_duration',
]);
export const duplicateCollectionTypeSchema = z.enum(['channel', 'personal', 'watch_later']);
export const duplicateErrorCodeSchema = z.enum([
  'invalid_request', 'invalid_cursor', 'authentication_required', 'unauthorized', 'forbidden', 'deleted_by_admin', 'feature_off',
  'not_found', 'stale_revision', 'idempotency_conflict', 'ineligible_selection',
  'job_in_progress', 'not_deleted', 'preview_expired', 'restore_window_expired', 'rate_limited',
  'service_unavailable',
]);

const pageQuery = {
  cursor: identifier.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
};
const channelQuery = {
  channelId: identifier.optional(),
};

export const duplicatePlaylistQuerySchema = z.object(pageQuery);
export const duplicateTrashQuerySchema = z.object({ ...pageQuery, ...channelQuery });
export const duplicateGroupQuerySchema = duplicateTrashQuerySchema.extend({
  confidence: duplicateConfidenceSchema.optional(),
});
export const adminDuplicateGroupQuerySchema = duplicateGroupQuerySchema.extend({
  crossChannel: z.enum(['true', 'false']).optional(),
});

export const duplicateVideoPreviewSchema = z.object({
  id: identifier,
  title: z.string(),
  titleEn: z.string().nullable(),
  titleAr: z.string().nullable(),
  thumbnailUrl: z.string().nullable(),
  durationSeconds: z.number().nonnegative().nullable(),
});
export const duplicateVideoSchema = duplicateVideoPreviewSchema.extend({
  channelId: identifier,
  channelName: z.string(),
  channelNameEn: z.string().nullable(),
  channelNameAr: z.string().nullable(),
  format: z.enum(['video', 'short']),
  sizeBytes: count.nullable(),
  views: count,
  uploadedAt: timestamp,
  publishedAt: timestamp.nullable(),
  visibility: z.enum(['public', 'unlisted', 'private']),
  isDraft: z.boolean(),
  scheduledPublishAt: timestamp.nullable(),
  hasChapters: z.boolean(),
  canRemove: z.boolean(),
  captionLanguages: z.array(z.string()),
  playlists: z.array(z.object({
    id: identifier,
    title: z.string(),
    titleEn: z.string().nullable(),
    titleAr: z.string().nullable(),
  })),
});

export const duplicateGroupSummarySchema = z.object({
  id: identifier,
  revision: identifier,
  confidence: duplicateConfidenceSchema,
  signals: z.array(duplicateSignalSchema),
  suggestedKeeperId: identifier,
  pinnedKeeperId: identifier.nullable(),
  keeper: duplicateVideoPreviewSchema,
  channels: z.array(z.object({
    id: identifier,
    name: z.string(),
    nameEn: z.string().nullable(),
    nameAr: z.string().nullable(),
  })),
  memberCount: count,
  crossChannel: z.boolean(),
  canRemove: z.boolean(),
});
export const duplicateGroupSchema = duplicateGroupSummarySchema.extend({
  members: z.array(duplicateVideoSchema),
  matches: z.array(z.object({
    leftId: identifier,
    rightId: identifier,
    confidence: duplicateConfidenceSchema,
    signals: z.array(duplicateSignalSchema),
  })),
});

export const duplicateJobSchema = z.object({
  id: identifier,
  kind: z.enum(['scan', 'remove', 'bulk_remove', 'playlist_remove', 'restore']),
  status: z.enum(['queued', 'running', 'retrying', 'succeeded', 'failed', 'cancelled']),
  channelId: identifier.nullable(),
  targetId: identifier.nullable(),
  createdAt: timestamp,
  startedAt: timestamp.nullable(),
  finishedAt: timestamp.nullable(),
  processed: count,
  total: count.nullable(),
  attempt: count,
  error: z.object({ code: duplicateErrorCodeSchema, message: z.string() }).nullable(),
});

export const duplicateTrashItemSchema = z.object({
  video: duplicateVideoSchema,
  keeperId: identifier,
  keeperTitle: z.string().nullable(),
  keeperTitleEn: z.string().nullable(),
  keeperTitleAr: z.string().nullable(),
  keeperDeleted: z.boolean(),
  removedAt: timestamp,
  restorableUntil: timestamp,
  canRestore: z.boolean(),
});

export const duplicatePlaylistGroupSchema = z.object({
  videoId: identifier,
  available: z.boolean(),
  video: duplicateVideoPreviewSchema.nullable(),
  suggestedKeeperEntryId: identifier,
  entries: z.array(z.object({
    id: identifier,
    position: z.number().int().positive(),
    addedAt: timestamp.nullable(),
  })),
});

const nextCursor = identifier.nullable();
export const duplicateGroupsPageSchema = z.object({
  items: z.array(duplicateGroupSummarySchema),
  nextCursor,
  lastScannedAt: timestamp.nullable(),
  canBulkRemove: z.boolean(),
  activeJobs: z.array(duplicateJobSchema),
});
export const duplicateTrashPageSchema = z.object({
  items: z.array(duplicateTrashItemSchema), nextCursor, activeJobs: z.array(duplicateJobSchema),
});
export const duplicatePlaylistPageSchema = z.object({
  items: z.array(duplicatePlaylistGroupSchema), revision: identifier, nextCursor, activeJobs: z.array(duplicateJobSchema),
});
export const duplicateRedirectSchema = z.object({
  targetId: identifier, format: z.enum(['video', 'short']), permanent: z.boolean(),
});

export const duplicateIdempotencyHeadersSchema = z.object({
  'idempotency-key': z.string().min(1).max(128),
});
export const duplicateGroupPathSchema = z.object({ groupId: identifier });
export const duplicateJobPathSchema = z.object({ jobId: identifier });
export const duplicateVideoPathSchema = z.object({ videoId: identifier });
export const duplicatePlaylistPathSchema = z.object({
  collectionType: duplicateCollectionTypeSchema,
  collectionId: identifier,
});

export const duplicateDismissSchema = z.object({ revision: identifier });
export const duplicateKeepSchema = duplicateDismissSchema.extend({ keeperId: identifier.nullable() });
export const duplicateRemoveSchema = duplicateDismissSchema.extend({
  keeperId: identifier,
  removeIds: z.array(identifier).min(1).max(100),
});
export const duplicateChannelRequestSchema = z.object(channelQuery);
export const duplicateBulkRemoveSchema = z.object({ previewId: identifier });
export const duplicateBulkPreviewSchema = z.object({
  previewId: identifier.nullable(),
  groupCount: count,
  videoCount: count,
  expiresAt: timestamp.nullable(),
});
export const duplicatePlaylistRemoveSchema = z.object({
  revision: identifier,
  groups: z.array(z.object({
    videoId: identifier,
    keeperEntryId: identifier,
    removeEntryIds: z.array(identifier).min(1).max(100),
  })).min(1).max(100),
}).refine(({ groups }) => groups.reduce((total, group) => total + group.removeEntryIds.length, 0) <= 100, {
  message: 'Select at most 100 entries',
  path: ['groups'],
});

export type DuplicateConfidence = z.infer<typeof duplicateConfidenceSchema>;
export type DuplicateSignal = z.infer<typeof duplicateSignalSchema>;
export type DuplicateVideo = z.infer<typeof duplicateVideoSchema>;
export type DuplicateGroup = z.infer<typeof duplicateGroupSchema>;
export type DuplicateGroupSummary = z.infer<typeof duplicateGroupSummarySchema>;
export type DuplicateJob = z.infer<typeof duplicateJobSchema>;
export type DuplicateTrashItem = z.infer<typeof duplicateTrashItemSchema>;
export type DuplicatePlaylistGroup = z.infer<typeof duplicatePlaylistGroupSchema>;
export type DuplicateCollectionType = z.infer<typeof duplicateCollectionTypeSchema>;
export type DuplicateErrorCode = z.infer<typeof duplicateErrorCodeSchema>;
