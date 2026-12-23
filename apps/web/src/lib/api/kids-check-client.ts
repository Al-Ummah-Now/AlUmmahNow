'use client';

/** The kids check of one of the caller's videos (its state and reasons), and asking a person for another look. */
import type { CreatorKidsCheck } from '@al-ummah/shared-types';
import { callUploadApi } from '@/lib/api/upload-client';

const path = (videoId: string) => `/api/videos/${encodeURIComponent(videoId)}/kids-check`;

/** null when it could not be read: the page then says nothing about it. */
export async function getKidsCheck(videoId: string, channelId: string): Promise<CreatorKidsCheck | null> {
  const res = await callUploadApi<CreatorKidsCheck>({ method: 'GET', path: path(videoId), channelId, retries: 1 }, 'Kids check unavailable');
  return res.success ? res.result ?? null : null;
}

export async function askKidsCheckAgain(videoId: string, channelId: string): Promise<{ check: CreatorKidsCheck | null; status?: number }> {
  const res = await callUploadApi<CreatorKidsCheck>({ method: 'POST', path: `${path(videoId)}/ask`, channelId }, 'Another look not asked for');
  return res.success ? { check: res.result ?? null } : { check: null, status: res.status };
}
