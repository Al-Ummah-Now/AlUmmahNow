'use client';

/** The uploads a closed page left on this channel: listed until the same file is chosen again, or they are removed. */
import { useCallback, useEffect, useState } from 'react';
import type { UploadStop } from '@al-ummah/shared-types';
import { getVideoUploadStatus } from '@/lib/api/upload-client';
import { fetchUploadAuthorization } from '@/lib/auth/client-token';
import { logger } from '@/lib/logger-client';
import { getApiUrl } from '@/lib/runtime-config';
import { requestUploadResume } from '@/lib/upload/resilient-tus';
import { forgetUpload, REMEMBERED_CHANGED_EVENT, unfinishedUploads, updateRemembered, type UnfinishedUpload } from '@/lib/upload/resume-store';
import { askUnfinished, isSameFile } from '@/lib/upload/unfinished';

export interface UnfinishedRow {
  upload: UnfinishedUpload;
  savedBytes: number;
  stop?: UploadStop;
  /** Another file was chosen for it */
  otherFile?: boolean;
}

/** An upload another tab was sending is listed soon after that tab is gone. */
const LOOK_AGAIN_MS = 30_000;

const keyOf = (upload: UnfinishedUpload) => upload.videoId;

/** `inQueue`: the videos this page's own queue shows (they are not listed twice). */
export function useUnfinishedUploads(channelId: string, inQueue: readonly string[], onContinue: (upload: UnfinishedUpload, file: File) => Promise<void>) {
  const [rows, setRows] = useState<UnfinishedRow[]>([]);

  useEffect(() => {
    setRows([]);
    if (!channelId) return;
    let left = false;
    const asked = new Set<string>();
    const change = (upload: UnfinishedUpload, next: Partial<UnfinishedRow> | null) => {
      if (left) return;
      setRows((all) => (next ? all.map((row) => (keyOf(row.upload) === keyOf(upload) ? { ...row, ...next } : row)) : all.filter((row) => keyOf(row.upload) !== keyOf(upload))));
    };
    const ask = async (upload: UnfinishedUpload) => {
      const state = await askUnfinished(upload, {
        authorization: () => fetchUploadAuthorization(),
        resume: async (videoId) => {
          const authorization = await fetchUploadAuthorization();
          return requestUploadResume(getApiUrl(), videoId, authorization ? { Authorization: authorization } : {});
        },
      });
      if (left) return;
      if (state.kind === 'completed') {
        updateRemembered(upload, channelId, { finished: true });
        change(upload, null);
        return;
      }
      if (state.kind === 'deleted') change(upload, { stop: { reason: 'deleted' } });
      if (state.kind !== 'waiting') return;
      change(upload, { savedBytes: state.savedBytes });
      const status = await getVideoUploadStatus(upload.videoId, channelId).catch(() => null);
      if (!status?.success || !status.result || left) return;
      const { finishBy } = status.result;
      updateRemembered(upload, channelId, { finishBy });
      change(upload, { upload: { ...upload, finishBy } });
    };
    const look = () => {
      const open = unfinishedUploads(channelId);
      // Begun again on this page (the single form), or in another tab: not waiting for its file any more
      const waiting = new Set(open.map(keyOf));
      for (const key of [...asked]) if (!waiting.has(key)) asked.delete(key);
      setRows((all) => (all.every((row) => waiting.has(keyOf(row.upload))) ? all : all.filter((row) => waiting.has(keyOf(row.upload)))));
      const found = open.filter((upload) => !asked.has(keyOf(upload)));
      if (found.length === 0) return;
      for (const upload of found) asked.add(keyOf(upload));
      setRows((all) => [...all, ...found.map((upload) => ({ upload, savedBytes: upload.savedBytes ?? 0 }))]);
      for (const upload of found) void ask(upload);
    };
    look();
    const timer = setInterval(look, LOOK_AGAIN_MS);
    window.addEventListener(REMEMBERED_CHANGED_EVENT, look);
    return () => {
      left = true;
      clearInterval(timer);
      window.removeEventListener(REMEMBERED_CHANGED_EVENT, look);
    };
  }, [channelId]);

  /** The same file goes on; another one is refused, and the row says so. */
  const choose = useCallback(async (row: UnfinishedRow, file: File) => {
    if (!(await isSameFile(file, row.upload))) {
      setRows((all) => all.map((r) => (keyOf(r.upload) === keyOf(row.upload) ? { ...r, otherFile: true } : r)));
      return;
    }
    setRows((all) => all.filter((r) => keyOf(r.upload) !== keyOf(row.upload)));
    await onContinue({ ...row.upload, savedBytes: row.savedBytes }, file);
  }, [onContinue]);

  /** Not wanted any more: forgotten here, and ended on the server so nothing of it stays. */
  const remove = useCallback(async (row: UnfinishedRow) => {
    setRows((all) => all.filter((r) => keyOf(r.upload) !== keyOf(row.upload)));
    forgetUpload(row.upload, row.upload.channelId);
    if (!row.upload.uploadUrl || row.stop) return;
    try {
      const authorization = await fetchUploadAuthorization();
      if (authorization) await fetch(row.upload.uploadUrl, { method: 'DELETE', headers: { Authorization: authorization, 'Tus-Resumable': '1.0.0' } });
    } catch (error) {
      // The server removes it by itself later
      logger.warn('[useUnfinishedUploads] Could not end the upload', { videoId: row.upload.videoId, error });
    }
  }, []);

  return { rows: rows.filter((row) => !inQueue.includes(row.upload.videoId)), choose, remove };
}
