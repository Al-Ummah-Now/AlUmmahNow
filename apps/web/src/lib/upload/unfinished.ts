/**
 * Uploads that were not finished when the page was closed: what the server has of them, and whether a
 * chosen file is the same one.
 */
import { tryFileFingerprint } from './fingerprint';
import type { ReauthoriseResult } from './resilient-tus';
import type { UnfinishedUpload } from './resume-store';

export type UnfinishedState =
  | { kind: 'waiting'; savedBytes: number }
  /** Finished after all (another tab or device), or the video is gone */
  | { kind: 'completed' }
  | { kind: 'deleted' }
  /** The server could not be asked: what was remembered counts */
  | { kind: 'unknown' };

export interface UnfinishedDeps {
  authorization: () => Promise<string | null>;
  resume: (videoId: string) => Promise<ReauthoriseResult>;
  fetchImpl?: typeof fetch;
}

/** Asks the server where the upload is. Only for uploads no page is sending: the question ends a running piece. */
export async function askUnfinished(upload: UnfinishedUpload, deps: UnfinishedDeps): Promise<UnfinishedState> {
  try {
    if (upload.uploadUrl) {
      const authorization = await deps.authorization();
      if (!authorization) return { kind: 'unknown' };
      const res = await (deps.fetchImpl ?? fetch)(upload.uploadUrl, {
        method: 'HEAD',
        headers: { Authorization: authorization, 'Tus-Resumable': '1.0.0' },
        cache: 'no-store',
      });
      const offset = res.headers.get('Upload-Offset');
      if (res.ok && offset !== null && Number.isFinite(Number(offset))) return { kind: 'waiting', savedBytes: Number(offset) };
      if (res.status !== 404 && res.status !== 410) return { kind: 'unknown' };
    }
    const answer = await deps.resume(upload.videoId);
    if (answer.kind === 'completed') return { kind: 'completed' };
    if (answer.kind === 'gone') return { kind: 'deleted' };
    return { kind: 'waiting', savedBytes: upload.savedBytes ?? 0 };
  } catch {
    return { kind: 'unknown' };
  }
}

/** The chosen file is the one this upload began with: the same size and content (its name may have changed). */
export async function isSameFile(file: File, upload: UnfinishedUpload): Promise<boolean> {
  if (file.size !== upload.size) return false;
  const hash = (await tryFileFingerprint(file))?.hash;
  if (hash && upload.hash) return hash === upload.hash;
  // No hash on one side (an insecure page): the name and date have to vouch for it
  return file.name === upload.name && file.lastModified === upload.lastModified;
}
