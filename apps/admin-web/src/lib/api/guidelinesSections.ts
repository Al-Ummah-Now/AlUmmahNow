'use server';

/** Which sections of the community guidelines page are hidden: admin-api /api/site-settings/community-guidelines. Super admins change them. */
import type { CommunityGuidelinesSection } from '@al-ummah/shared-types';
import { AdminApiError, type ActionResult } from './errors';
import { fetchAdmin, navigateForPasskey } from './request';

const PATH = '/api/site-settings/community-guidelines';

async function result<T>(call: Promise<T>): Promise<ActionResult<T>> {
  try {
    return { ok: true, data: await call };
  } catch (error) {
    await navigateForPasskey(error);
    if (error instanceof AdminApiError) return { ok: false, status: error.status, error: error.message, ...(error.code ? { code: error.code } : {}) };
    return { ok: false, status: 500, error: error instanceof Error ? error.message : 'Unknown error' };
  }
}

export async function getGuidelinesSections(): Promise<ActionResult<{ hidden: CommunityGuidelinesSection[]; canEdit: boolean }>> {
  return result(fetchAdmin(PATH));
}

export async function setGuidelinesSection(section: CommunityGuidelinesSection, hidden: boolean): Promise<ActionResult<{ hidden: CommunityGuidelinesSection[] }>> {
  return result(fetchAdmin(PATH, { method: 'PUT', body: JSON.stringify({ section, hidden }) }));
}
