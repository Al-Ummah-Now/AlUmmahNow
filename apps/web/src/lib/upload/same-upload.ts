/**
 * May this file go on in an upload the server already has? A video keeps its last server upload, also
 * when that one was of another file ("Upload again" takes any file): going on in it would make one
 * video of two files, even when both have the same size.
 *
 * - The size has to match, and the content (SHA-256 of the first and last MiB) wherever both are known:
 *   from the server, else from what this browser kept about that upload. The name may have changed then.
 * - Without a hash the original file name has to match. Nothing known: not the same.
 *
 * Otherwise the file starts from 0 in the same video. An upload an open page made itself never gets
 * here: it always goes on in its own (resilient-tus.ts).
 */

import { rememberedUploadsAt } from './resume-store';

/** The server's earlier upload of a video, as its answers name it. */
export interface EarlierUpload {
  tusUploadId?: string;
  tusUploadFileSize?: number;
  tusUploadFileName?: string;
  tusUploadFileHash?: string;
}

export interface FileToSend {
  name: string;
  size: number;
  /** SHA-256 of the first and last MiB (fingerprint.ts), when it could be read */
  hash?: string;
}

// A name from a Mac and the same name typed elsewhere can be written with different code points
export const sameName = (a: string, b: string) => a.normalize('NFC') === b.normalize('NFC');

/** Where `file` goes on in the granted earlier upload, or undefined: it starts a new one in the same video. */
export function grantedUploadUrl(endpoint: string, grant: EarlierUpload, file: FileToSend): string | undefined {
  const id = grant.tusUploadId;
  if (!id) return undefined;
  const kept = rememberedUploadsAt(id);
  const sizes = [grant.tusUploadFileSize, ...kept.map((k) => k.size)];
  if (sizes.some((size) => size !== undefined && size !== file.size)) return undefined;
  const known = <T,>(fromServer: T | undefined, here: (T | undefined)[]) => (fromServer ? [fromServer] : here.filter((x): x is T => !!x));
  const hashes = known(grant.tusUploadFileHash, kept.map((k) => k.hash));
  const names = known(grant.tusUploadFileName, kept.map((k) => k.name));
  const same = file.hash && hashes.length > 0 ? hashes.every((hash) => hash === file.hash) : names.length > 0 && names.every((name) => sameName(name, file.name));
  return same ? `${endpoint.replace(/\/+$/, '')}/${id}` : undefined;
}

/** The same for an initiate's answer: its video was found by this file's fingerprint, which vouches for an upload of an older server that kept no name. */
export function initiatedUploadUrl(endpoint: string, answer: EarlierUpload, file: FileToSend): string | undefined {
  return grantedUploadUrl(endpoint, answer.tusUploadFileName || answer.tusUploadFileHash ? answer : { ...answer, tusUploadFileName: file.name }, file);
}
