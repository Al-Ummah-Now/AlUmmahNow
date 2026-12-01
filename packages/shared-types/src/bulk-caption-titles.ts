import type { AdminJobStatus } from './admin-content';
import type { TitleSuggestion } from './title-suggestion';

export const BULK_CAPTION_TITLE_LIMIT = 2000;
export const CAPTION_TITLE_PREVIEW_BATCH = 24;
export type CaptionTitleReviewPair = Partial<TitleSuggestion>;

export type BulkCaptionTitlePreview =
  | { videoId: string; status: 'ready'; current: CaptionTitleReviewPair; suggestion: CaptionTitleReviewPair; handSet: boolean; review: string }
  | { videoId: string; status: 'no_suggestion' | 'unavailable' | 'failed' };

export interface BulkCaptionTitleChoice {
  videoId: string;
  review?: string;
  overwrite?: true;
}

export type BulkCaptionTitleItemStatus = 'replaced' | 'no_suggestion' | 'changed' | 'unavailable' | 'failed';
export interface BulkCaptionTitleItem {
  videoId: string;
  status: BulkCaptionTitleItemStatus;
}

export type BulkCaptionTitleRequest =
  | { action: 'preview'; channelId: string; ids: string[] }
  | { action: 'apply'; channelId: string; operationId: string; items: BulkCaptionTitleChoice[] }
  | { action: 'status'; channelId: string; jobId: string }
  | { action: 'retry'; channelId: string; jobId: string; operationId: string }
  | { action: 'undo'; channelId: string; jobId: string; videoId: string };

export interface BulkCaptionTitleJob {
  id: string;
  replacementId: string;
  status: AdminJobStatus;
  total: number;
  items: BulkCaptionTitleItem[];
}

export interface BulkCaptionTitleResponse {
  preview?: BulkCaptionTitlePreview[];
  job?: BulkCaptionTitleJob;
  undone?: true;
}
