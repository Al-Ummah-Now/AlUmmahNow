/**
 * Uploaded pictures while women are blurred (docs/features/blur-women.md §Uploaded pictures): covers, avatars, banners
 * and the pictures of posts. A picture has one row in SEARCH_DB `picture_blur`; records, lists and the search index keep
 * the address it was uploaded to, and every answer replaces it (api-videos lib/media/picture-blur.ts). There is no
 * switch on a picture: where a woman is found, everyone gets the blurred copy.
 */
import { newMediaRev } from './media-delivery';

export const PICTURE_BLUR_TABLE = 'picture_blur';
/** Takes the place of a video's id in the media folders, so the media Worker serves and signs a picture like a frame. */
export const PICTURES_FOLDER = 'pictures';
/** A plain grey picture, shown for one with a woman that has no blurred copy. */
export const GREY_PICTURE_KEY = `pub/${PICTURES_FOLDER}/grey/picture.png`;
/** What the check can read, and so what may be kept as a clear file. */
export const PICTURE_EXTS = ['jpg', 'jpeg', 'png', 'webp', 'gif'] as const;

/**
 * A row's key from a stored path: one key for one file. Older addresses have two slashes after the host, which is the
 * same file. Any other way to write a second address of it (dot segments, encoded ones too, empty segments,
 * backslashes) has no key.
 */
export function pictureKey(path: string): string | null {
  const key = path.replace(/^\/+/, '/');
  if (key.includes('\\') || key.slice(1).split('/').some((part) => !part || /^(?:\.|%2e){1,2}$/i.test(part))) return null;
  return key;
}

export interface PictureBlur {
  path: string;
  /** `failed`: tried too often, or unreadable */
  state: 'waiting' | 'none' | 'women' | 'failed';
  clear: 'public' | 'private';
  clearRev: string;
  ext: string;
  /** The copy everyone is shown: blurred where a woman was found, else the picture itself when its clear file is private and it was checked or its check failed */
  shownRev: string | null;
  shownExt: string | null;
}

export const clearPictureFile = (p: Pick<PictureBlur, 'ext'>): string => `clear.${p.ext}`;
export const clearPictureKey = (p: Pick<PictureBlur, 'clearRev' | 'ext'>): string => `priv/${PICTURES_FOLDER}/${p.clearRev}/${clearPictureFile(p)}`;
export const shownPictureKey = (rev: string, ext: string): string => `pub/${PICTURES_FOLDER}/${rev}/picture.${ext}`;
export const newPictureRev = newMediaRev;

/**
 * What everyone is shown while women are blurred: the picture at its own address, its public copy, or nothing of it. A
 * picture that is not checked, or can't be, is shown as it is: by a copy when its file is private. Hidden is only one with a
 * woman, or whose file is private, that has no copy.
 */
export function pictureShown(p: PictureBlur | undefined): 'original' | 'copy' | 'hidden' {
  if (!p || (p.state !== 'women' && p.clear === 'public')) return 'original';
  return p.shownRev && p.shownExt ? 'copy' : 'hidden';
}
