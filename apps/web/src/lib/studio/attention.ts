/**
 * Where each Needs attention reason is fixed (shared-types studio-attention.ts). Every chip on a row
 * links there: the list that holds the recovery action, the edit page's own section, or the
 * channel's duplicates page.
 */

import type { StudioAttentionReason } from '@al-ummah/shared-types';

export function attentionHref(reason: StudioAttentionReason, locale: string, channelId: string, videoId: string, duplicateGroupId?: string): string {
  const content = `/${locale}/studio/${encodeURIComponent(channelId)}/content`;
  const edit = `${content}/videos/${encodeURIComponent(videoId)}/edit`;
  switch (reason) {
    // Upload again / Process again live on the Failed list
    case 'failed': return `${content}/videos?status=failed`;
    // Appeal and Resubmit live on the Not approved list
    case 'not_approved': return `${content}/videos?status=not_approved`;
    // Processing shows the transcode step and Process again
    case 'stuck': return `${content}/videos?status=processing`;
    case 'caption_failed': return `${edit}#video-edit-subtitles`;
    case 'missing_thumbnail':
    case 'thumbnail_mismatch': return `${edit}#video-edit-thumbnail`;
    // That group's compare view when the API named it, else the channel's duplicate groups
    case 'duplicate': return duplicateGroupId ? `${content}/duplicates?group=${encodeURIComponent(duplicateGroupId)}` : `${content}/duplicates`;
    // The title (placeholder) and the delivery problem are fixed from the video's edit page
    case 'placeholder_title':
    case 'delivery':
    default: return edit;
  }
}
