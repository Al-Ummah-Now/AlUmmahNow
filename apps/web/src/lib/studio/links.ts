import { setReuploadFileParams } from '@/lib/dashboard/reupload';

/** Links from Studio to pages outside it. */

/** The upload page with this channel chosen (its channel picker reads ?channel=). */
export function studioUploadHref(locale: string, channelId: string): string {
  return `/${locale}/upload?channel=${encodeURIComponent(channelId)}`;
}

/** Re-upload into a failed video, on its channel (lib/dashboard/reupload.ts). */
export function studioReuploadHref(locale: string, channelId: string, video: { id: string; title?: string; titleLocalized?: Record<string, string | null | undefined> | null; originalFilename?: string | null; fileSize?: number | null }): string {
  const params = new URLSearchParams({ resume: video.id });
  setReuploadFileParams(params, video);
  params.set('channel', channelId);
  return `/${locale}/upload?${params.toString()}`;
}

/** Studio's Live tab for this channel: create a stream, then its Go live page. */
export function studioLiveHref(locale: string, channelId: string): string {
  return `/${locale}/studio/${encodeURIComponent(channelId)}/content/live`;
}

/** The focused editing task within a channel's Studio. */
export function isStudioVideoEditPath(pathname: string | null): boolean {
  return /^\/[^/]+\/studio\/[^/]+\/content\/videos\/[^/]+\/edit\/?$/.test(pathname ?? '');
}
