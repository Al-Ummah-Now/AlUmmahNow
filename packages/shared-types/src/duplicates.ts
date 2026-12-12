import { z } from 'zod';

const identifier = z.string().min(1);
const timestamp = z.iso.datetime({ offset: true });
const count = z.number().int().nonnegative();

export const duplicateScopeSchema = z.enum(['studio', 'admin']);
export const duplicateConfidenceSchema = z.enum(['exact', 'likely', 'possible']);
export const duplicateSignalSchema = z.enum([
  'content_hash', 'import_source', 'upload_fingerprint', 'title_duration',
  'thumbnail_duration', 'keyframe_duration', 'rendition_duration',
]);
export const duplicateCollectionTypeSchema = z.enum(['channel', 'personal', 'watch_later', 'saved']);
export const duplicateErrorCodeSchema = z.enum([
  'invalid_request', 'invalid_cursor', 'unauthenticated', 'forbidden', 'feature_off',
  'not_found', 'stale_revision', 'idempotency_conflict', 'ineligible_selection',
  'job_in_progress', 'preview_expired', 'restore_window_expired', 'rate_limited',
  'temporarily_unavailable',
]);

const pageQuery = {
  cursor: identifier.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
};
const scopeQuery = {
  scope: duplicateScopeSchema.default('studio'),
};
const channelQuery = {
  channelId: identifier.optional(),
};

export const duplicateScopeQuerySchema = z.object(scopeQuery);
export const duplicatePlaylistQuerySchema = z.object(pageQuery);
export const duplicateTrashQuerySchema = z.object({ ...pageQuery, ...scopeQuery, ...channelQuery });
export const duplicateGroupQuerySchema = duplicateTrashQuerySchema.extend({
  confidence: duplicateConfidenceSchema.optional(),
  crossChannel: z.enum(['true', 'false']).optional(),
});

export const duplicateVideoSchema = z.object({
  id: identifier,
  channelId: identifier,
  titleEn: z.string().nullable(),
  titleAr: z.string().nullable(),
  thumbnailUrl: z.string().nullable(),
  durationSeconds: z.number().nonnegative().nullable(),
  sizeBytes: count.nullable(),
  views: count,
  uploadedAt: timestamp,
  publishedAt: timestamp.nullable(),
  visibility: z.string(),
  captionLanguages: z.array(z.string()),
  playlists: z.array(z.object({ id: identifier, title: z.string() })),
});

export const duplicateGroupSummarySchema = z.object({
  id: identifier,
  revision: identifier,
  confidence: duplicateConfidenceSchema,
  suggestedKeeperId: identifier,
  pinnedKeeperId: identifier.nullable(),
  channelIds: z.array(identifier),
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
  kind: z.enum(['scan', 'remove', 'bulk_remove', 'playlist_remove']),
  status: z.enum(['queued', 'running', 'succeeded', 'failed']),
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
  removedAt: timestamp,
  restorableUntil: timestamp,
  canRestore: z.boolean(),
});

export const duplicatePlaylistGroupSchema = z.object({
  videoId: identifier,
  revision: identifier,
  suggestedKeeperEntryId: identifier,
  entries: z.array(z.object({
    id: identifier,
    position: count,
    addedAt: timestamp.nullable(),
  })),
});

const nextCursor = identifier.nullable();
export const duplicateGroupsPageSchema = z.object({
  items: z.array(duplicateGroupSummarySchema),
  nextCursor,
  lastScannedAt: timestamp.nullable(),
});
export const duplicateTrashPageSchema = z.object({ items: z.array(duplicateTrashItemSchema), nextCursor });
export const duplicatePlaylistPageSchema = z.object({ items: z.array(duplicatePlaylistGroupSchema), nextCursor });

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
export const duplicateKeepSchema = duplicateDismissSchema.extend({ keeperId: identifier });
export const duplicateRemoveSchema = duplicateKeepSchema.extend({
  removeIds: z.array(identifier).min(1).max(100),
});
export const duplicateChannelRequestSchema = z.object(channelQuery);
export const duplicateBulkRemoveSchema = z.object({ previewId: identifier });
export const duplicateBulkPreviewSchema = z.object({
  previewId: identifier,
  groupCount: count,
  videoCount: count,
  expiresAt: timestamp,
});
export const duplicatePlaylistRemoveSchema = z.object({
  groups: z.array(z.object({
    videoId: identifier,
    revision: identifier,
    keeperEntryId: identifier,
    removeEntryIds: z.array(identifier).min(1).max(100),
  })).min(1).max(100),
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
export type DuplicateScope = z.infer<typeof duplicateScopeSchema>;
export type DuplicateErrorCode = z.infer<typeof duplicateErrorCodeSchema>;
