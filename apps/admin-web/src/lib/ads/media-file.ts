/** The file an admin chose, made ready in the browser: a 16:9 JPEG of the card's size, and for a video its still as well. */
import { AD_IMAGE, AD_IMAGE_MIN, AD_VIDEO, cropRect, type AdMedia, type ThumbnailCropSize } from '@al-ummah/shared-types';
import { loadImageFile } from '@/components/content/ThumbnailCropDialog';

export interface AdFiles {
  image: File;
  video: File | null;
}
/** What the form shows and sends, or what is wrong (ads.problems). */
export type PreparedMedia = { media: AdMedia; files: AdFiles } | { problem: string };

/** Nothing tells when a browser gives up on a video */
const VIDEO_TIMEOUT_MS = 20_000;

/** The middle of it, in the card's shape and size. */
async function still(source: CanvasImageSource, size: ThumbnailCropSize): Promise<File> {
  const { sx, sy, sw, sh } = cropRect(size, AD_IMAGE.width / AD_IMAGE.height, 1, 0, 0);
  const canvas = Object.assign(document.createElement('canvas'), { width: AD_IMAGE.width, height: AD_IMAGE.height });
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Canvas is not available');
  context.imageSmoothingQuality = 'high';
  context.drawImage(source, sx, sy, sw, sh, 0, 0, AD_IMAGE.width, AD_IMAGE.height);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9));
  if (!blob) throw new Error('Could not encode the picture');
  return new File([blob], 'ad.jpg', { type: 'image/jpeg' });
}

/** Too small to be sharp on the card, measured on the part that is kept. */
export const adPictureTooSmall = (size: ThumbnailCropSize): boolean => cropRect(size, AD_IMAGE.width / AD_IMAGE.height, 1, 0, 0).sw < AD_IMAGE_MIN.width;

const once = (video: HTMLVideoElement, event: 'loadeddata' | 'seeked') =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`No ${event}`)), VIDEO_TIMEOUT_MS);
    const end = (done: () => void) => () => { clearTimeout(timer); done(); };
    video.addEventListener(event, end(resolve), { once: true });
    video.addEventListener('error', end(() => reject(new Error('The video can not be read'))), { once: true });
  });

async function readVideo(url: string): Promise<{ problem: string } | { image: File }> {
  const video = Object.assign(document.createElement('video'), { muted: true, playsInline: true, preload: 'auto' });
  const loaded = once(video, 'loadeddata');
  video.src = url;
  await loaded;
  if (video.duration > AD_VIDEO.maxSeconds) return { problem: 'video_long' };
  const size = { width: video.videoWidth, height: video.videoHeight };
  if (!size.width || !size.height) return { problem: 'invalid_video' };
  // The first frame is often black
  const seeked = once(video, 'seeked');
  video.currentTime = Math.min(1, video.duration / 2);
  await seeked;
  return { image: await still(video, size) };
}

/** The addresses of the answer are the browser's own: `URL.revokeObjectURL` when they are no longer shown. */
export async function prepareAdMedia(file: File): Promise<PreparedMedia> {
  if (file.type === AD_VIDEO.type) {
    if (file.size > AD_VIDEO.maxBytes) return { problem: 'video_size' };
    const url = URL.createObjectURL(file);
    const read = await readVideo(url).catch(() => ({ problem: 'invalid_video' }));
    if ('problem' in read) {
      URL.revokeObjectURL(url);
      return read;
    }
    return { media: { image: URL.createObjectURL(read.image), video: url }, files: { image: read.image, video: file } };
  }
  try {
    const { url, size } = await loadImageFile(file);
    try {
      if (adPictureTooSmall(size)) return { problem: 'image_small' };
      const picture = Object.assign(new Image(), { src: url });
      await picture.decode();
      const image = await still(picture, size);
      return { media: { image: URL.createObjectURL(image), video: null }, files: { image, video: null } };
    } finally {
      URL.revokeObjectURL(url);
    }
  } catch {
    return { problem: 'invalid_image' };
  }
}
