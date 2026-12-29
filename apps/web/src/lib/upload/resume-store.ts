/**
 * Which video each picked file is being uploaded into, kept in localStorage so
 * a page reload or a browser crash resumes the SAME video (and, through the
 * per-video tus fingerprint, the same upload URL at Bunny's offset) when the
 * user picks the file again, instead of creating a new video from byte 0.
 *
 * Keyed by channel + file identity (name, size, lastModified). Entries are
 * dropped when an upload is cancelled or removed, and 14 days after its last byte
 * (as long as the server keeps an unfinished upload). A finished
 * upload keeps its entry, so picking the file again shows "Already uploaded"
 * (uploadResume answers completed) instead of a duplicate video, in the batch
 * and the single uploader alike; the single uploader creates a new video only
 * when the user picks "Upload again as a new video" (picked-file.ts).
 *
 * An unfinished entry also keeps what the page needs to list it again after it was
 * closed (unfinishedUploads): the file's name, size and hash, so that only the same
 * file goes on, and how much of it the server has.
 */

export interface RememberedUpload {
  videoId: string;
  channelId: string;
  /** The last byte the server accepted (or when it began) */
  savedAt: number;
  /** The file it is being uploaded from (entries of an older page have none) */
  name?: string;
  size?: number;
  lastModified?: number;
  /** SHA-256 of its first and last MiB (fingerprint.ts) */
  hash?: string;
  title?: string;
  /** Where the upload lives on the server */
  uploadUrl?: string;
  savedBytes?: number;
  /** The last day to finish it ("2027-01-11"); absent when nothing is removed */
  finishBy?: string;
  finished?: boolean;
  /** When a page last said it is sending it: another tab must not touch it meanwhile */
  sendingAt?: number;
}

/** An upload the server still waits for, found again after the page was closed. */
export type UnfinishedUpload = RememberedUpload & Required<Pick<RememberedUpload, 'name' | 'size' | 'lastModified'>>;

type FileIdentity = Pick<File, 'name' | 'size' | 'lastModified'>;

const STORAGE_KEY = 'aun-upload-resume:v1';
export const REMEMBERED_UPLOAD_TTL_MS = 14 * 24 * 3600 * 1000;
const MAX_ENTRIES = 200;
/** A page that is sending says so more often than this. */
export const SENDING_FRESH_MS = 90_000;

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

function defaultStorage(): StorageLike | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function fileResumeKey(file: FileIdentity, channelId: string): string {
  return `${channelId}:${file.name}:${file.size}:${file.lastModified}`;
}

function readAll(storage: StorageLike | null): Record<string, RememberedUpload> {
  if (!storage) return {};
  try {
    const parsed = JSON.parse(storage.getItem(STORAGE_KEY) || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeAll(storage: StorageLike | null, entries: Record<string, RememberedUpload>, now: number): void {
  if (!storage) return;
  const fresh = Object.entries(entries)
    .filter(([, e]) => e && typeof e.videoId === 'string' && now - e.savedAt < REMEMBERED_UPLOAD_TTL_MS)
    .sort(([, a], [, b]) => b.savedAt - a.savedAt)
    .slice(0, MAX_ENTRIES);
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(fresh)));
  } catch {
    // storage full or blocked: resuming after a reload is best effort
  }
}

export type RememberDetails = Partial<Pick<RememberedUpload, 'hash' | 'title' | 'uploadUrl' | 'savedBytes' | 'finishBy' | 'finished' | 'sendingAt'>>;

/** On this window when an upload begins, goes on or is dropped here. */
export const REMEMBERED_CHANGED_EVENT = 'aun:remembered-uploads';

function tellChanged(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(REMEMBERED_CHANGED_EVENT));
}

/** Remembers the file's upload; the same video keeps what was known about it. */
export function rememberUpload(file: FileIdentity, channelId: string, videoId: string, now = Date.now(), storage = defaultStorage(), details: RememberDetails = {}): void {
  const entries = readAll(storage);
  const key = fileResumeKey(file, channelId);
  const entry = entries[key];
  // Another file under the same name, size and date: what was known is about the other one's bytes
  const otherContent = !!(entry?.hash && details.hash && entry.hash !== details.hash);
  const known = entry?.videoId === videoId && !otherContent ? entry : undefined;
  entries[key] = { ...known, ...details, videoId, channelId, savedAt: now, name: file.name, size: file.size, lastModified: file.lastModified };
  writeAll(storage, entries, now);
  tellChanged();
}

/** Adds to a remembered upload; nothing when it is not remembered (cancelled meanwhile). A new byte count counts as new bytes. */
export function updateRemembered(file: FileIdentity, channelId: string, details: RememberDetails, now = Date.now(), storage = defaultStorage()): void {
  const entries = readAll(storage);
  const key = fileResumeKey(file, channelId);
  const entry = entries[key];
  if (!entry) return;
  const moved = details.savedBytes !== undefined && details.savedBytes > (entry.savedBytes ?? 0);
  entries[key] = { ...entry, ...details, ...(moved || details.finished ? { savedAt: now } : {}) };
  writeAll(storage, entries, now);
}

/** The channel's uploads that are not finished and that no open page is sending now, the newest first. */
export function unfinishedUploads(channelId: string, now = Date.now(), storage = defaultStorage()): UnfinishedUpload[] {
  return Object.values(readAll(storage))
    .filter((e): e is UnfinishedUpload =>
      e?.channelId === channelId && !e.finished && typeof e.name === 'string' && typeof e.size === 'number' && typeof e.lastModified === 'number'
      && now - e.savedAt < REMEMBERED_UPLOAD_TTL_MS && (!e.sendingAt || now - e.sendingAt >= SENDING_FRESH_MS))
    .sort((a, b) => b.savedAt - a.savedAt);
}

export function findRememberedUpload(file: FileIdentity, channelId: string, now = Date.now(), storage = defaultStorage()): RememberedUpload | null {
  const entry = readAll(storage)[fileResumeKey(file, channelId)];
  if (!entry || now - entry.savedAt >= REMEMBERED_UPLOAD_TTL_MS) return null;
  return entry;
}

/** What this browser kept about the server upload `id` (the last part of its address). */
export function rememberedUploadsAt(id: string, now = Date.now(), storage = defaultStorage()): RememberedUpload[] {
  return Object.values(readAll(storage)).filter((e) => e?.uploadUrl?.split('/').pop() === id && now - e.savedAt < REMEMBERED_UPLOAD_TTL_MS);
}

export function forgetUpload(file: FileIdentity, channelId: string, now = Date.now(), storage = defaultStorage()): void {
  const entries = readAll(storage);
  const key = fileResumeKey(file, channelId);
  if (!(key in entries)) return;
  delete entries[key];
  writeAll(storage, entries, now);
  tellChanged();
}
