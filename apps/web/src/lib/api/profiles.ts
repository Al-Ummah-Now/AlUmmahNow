'use server';

import { cache } from 'react';
import { Profile } from "@/interfaces";
import { ApiResponse, ProfileUpdateRequest } from "./types";
import { unwrapProfile } from "./profiles-utils";
import { invalidateServerProfile, readServerProfile } from "./server-profile-cache";
import { apiRequestServer, apiRequestServerResult, buildApiUrl } from "./api-client";
import { reportWebServerError } from '@/lib/errors/server-report';
import { apiSegment } from "@/lib/security/safe-input";
import { getServerAuthContext } from "./server-auth";
import {
  logApiSuccess,
  logApiError,
  logApiAuth,
  logApiStep
} from "./logger";
import { logger } from '@/lib/logger-server';
import { VIDEOS_ACCOUNT_PENDING_DELETION_CODE, VIDEOS_BANNED_CODE } from '@al-ummah/shared-types';

/**
 * GET /api/profile for the signed-in user (#277):
 * - React's `cache` deduplicates multiple calls within one server render.
 * - `readServerProfile` caches the signed-in user's own profile in isolate memory for a
 *   short TTL (30 s), keyed by userId + access-token SHA-256 fingerprint, never shared
 *   across users, never caching null/404/errors, and invalidated on any profile edit.
 */
const readOwnProfile = cache((userId: string, accessToken: string): Promise<Profile | null> =>
  readServerProfile(userId, accessToken, async () => {
    const result = await apiRequestServer<unknown>(
      {
        method: 'GET',
        url: buildApiUrl('/api/profile'),
        functionName: 'getProfileCurrent',
        // No profile yet: a first sign-in
        expectedStatuses: [404]
      },
      getServerAuthContext,
      true // require auth
    );

    if (!result) {
      return null;
    }

    const profile = unwrapProfile(result);
    if (!profile && result && typeof result === 'object') {
      logApiError('getProfileCurrent', 'Response format not recognized', { responseKeys: Object.keys(result) });
    }
    return profile;
  })
);

/**
 * Invalidates the signed-in user's server-side own-profile cache (called after direct
 * browser-to-API avatar/cover uploads that bypass the web worker's profile mutations).
 */
export async function invalidateOwnProfileCache(): Promise<void> {
  const authContext = await getServerAuthContext();
  if (authContext?.userId) {
    invalidateServerProfile(authContext.userId);
  }
}

/**
 * Get the current authenticated user's profile
 * GET /api/profile
 * Server action that properly handles HttpOnly cookies
 * Uses authenticated user ID automatically
 */
export async function getProfileCurrent(): Promise<Profile | null> {
  const fnName = 'getProfileCurrent';

  const authContext = await getServerAuthContext();
  if (!authContext) {
    // Signed out, or a session that just ended: an answer, not an error
    logApiStep({ functionName: fnName, step: 'Not authenticated' });
    return null;
  }

  logApiAuth(fnName, {
    userId: authContext.userId,
    hasToken: true,
    tokenLength: authContext.accessToken?.length
  });

  const profile = await readOwnProfile(authContext.userId ?? '', authContext.accessToken ?? '');

  if (profile) {
    logApiSuccess(fnName, 'Profile retrieved successfully', {
      id: profile.id,
      email: profile.email,
      firstName: profile.firstName,
      lastName: profile.lastName,
      hasAvatar: !!profile.avatarUrl,
      hasCover: !!profile.coverUrl
    });
  }

  return profile;
}

/**
 * Get a profile by userId
 * GET /api/profiles/{userId}
 * Server action that fetches any user's profile by their userId
 * Uses current user's authentication for the request
 */
export async function getProfileById(userId: string): Promise<Profile | null> {
  const fnName = 'getProfileById';

  const authContext = await getServerAuthContext();
  if (!authContext) {
    // Signed out, or a session that just ended: an answer, not an error
    logApiStep({ functionName: fnName, step: 'Not authenticated' });
    return null;
  }

  logger.debug(`[${fnName}] 🔐 Authentication:`);
  logger.debug(`[${fnName}]   Requesting User ID: ${authContext.userId}`);
  logger.debug(`[${fnName}]   Target User ID: ${userId}`);
  logger.debug(`[${fnName}]   Has Token: true`);
  logger.debug(`[${fnName}]   Token Length: ${authContext.accessToken?.length} chars`);

  let profile: Profile | null;
  if (userId === authContext.userId) {
    // Account details come only from the authenticated self route
    profile = await readOwnProfile(authContext.userId, authContext.accessToken ?? '');
  } else {
    const result = await apiRequestServer<unknown>(
      {
        method: 'GET',
        url: buildApiUrl(`/api/profiles/${apiSegment(userId)}`),
        functionName: fnName,
      },
      getServerAuthContext,
      true // require auth
    );
    if (!result) {
      return null;
    }
    profile = unwrapProfile(result);
    if (!profile && result && typeof result === 'object') {
      logApiError(fnName, 'Response format not recognized', { responseKeys: Object.keys(result) });
    }
  }

  if (profile) {
    logApiSuccess(fnName, 'Profile retrieved successfully', {
      id: profile.id,
      email: profile.email,
      firstName: profile.firstName,
      lastName: profile.lastName,
      hasAvatar: !!profile.avatarUrl,
      hasCover: !!profile.coverUrl
    });
  }

  return profile;
}

/**
 * A site path such as the default '/avatar.png' is a placeholder, never an upload: the API refuses
 * any image this account did not upload (400 on the field), so a create leaves it out.
 */
function withoutPlaceholderImages<T extends { avatarUrl?: string; coverUrl?: string }>(data: T): T {
  const out = { ...data };
  for (const field of ['avatarUrl', 'coverUrl'] as const) {
    const value = out[field];
    if (typeof value === 'string' && value.trim().startsWith('/')) delete out[field];
  }
  return out;
}

/**
 * Create a new profile for the current authenticated user
 * POST /api/profiles
 * Server action that properly handles HttpOnly cookies
 * Uses authenticated user ID automatically
 */
export async function createProfileAPI(
  data: ProfileUpdateRequest
): Promise<ApiResponse<{ profile: Profile }> | null> {
  const fnName = 'createProfileAPI';

  logger.debug(`[${fnName}] Starting profile creation...`);

  const authContext = await getServerAuthContext();
  if (!authContext) {
    logger.error(`[${fnName}] Not authenticated - no auth context`);
    logApiError(fnName, 'Not authenticated');
    return null;
  }

  logger.debug(`[${fnName}] Auth context:`, {
    userId: authContext.userId,
    hasToken: !!authContext.accessToken,
    tokenLength: authContext.accessToken?.length
  });

  logApiAuth(fnName, {
    userId: authContext.userId,
    hasToken: true,
    tokenLength: authContext.accessToken?.length
  });

  const requestBody = { ...withoutPlaceholderImages(data), id: authContext.userId };
  logger.debug(`[${fnName}] Request body:`, { ...requestBody, email: '***' });

  const answer = await apiRequestServerResult<ApiResponse<{ profile: Profile }>>(
    {
      method: 'POST',
      url: buildApiUrl('/api/profiles'),
      body: requestBody,
      functionName: fnName,
      // The create is an upsert keyed by the user id, so a try that lost its connection is safe to repeat (#2201)
      retryNetworkErrors: true,
    },
    getServerAuthContext,
    true // require auth
  );
  const result = answer.data;

  if (result) {
    invalidateServerProfile(authContext.userId);
    logApiSuccess(fnName, 'Profile created successfully', result);
  } else {
    logger.error(`[${fnName}] Profile creation returned null`, { status: answer.status });
    // No answer at all, even after the retries: the Errors page gets one group for it. The form
    // stays filled and shows "try again" (profile/create page).
    if (answer.status === null) {
      await reportWebServerError(new Error('Profile create got no answer from the videos API'), {
        route: 'profile:create',
        extra: { stage: 'api_request' },
      });
    }
  }

  return result;
}

/**
 * Update the current authenticated user's profile
 * PUT /api/profile
 * Server action that properly handles HttpOnly cookies
 */
export async function updateProfileAPI(
  data: ProfileUpdateRequest
): Promise<ApiResponse<{ profile: Profile }> | null> {
  const fnName = 'updateProfileAPI';

  const authContext = await getServerAuthContext();
  if (!authContext) {
    logApiError(fnName, 'Not authenticated');
    return null;
  }

  logApiAuth(fnName, {
    hasToken: true,
    tokenLength: authContext.accessToken?.length
  });

  const result = await apiRequestServer<ApiResponse<{ profile: Profile }>>(
    {
      method: 'PUT',
      url: buildApiUrl('/api/profile'),
      body: data,
      functionName: fnName
    },
    getServerAuthContext,
    true // require auth
  );

  if (result) {
    invalidateServerProfile(authContext.userId);
    logApiSuccess(fnName, 'Profile updated successfully', result);
  }

  return result;
}

/**
 * Delete the current authenticated user's profile
 * DELETE /api/profile
 * Server action that properly handles HttpOnly cookies
 * Uses authenticated user ID automatically
 */
export async function deleteProfileAPI(): Promise<{ success: boolean } | null> {
  const fnName = 'deleteProfileAPI';

  const authContext = await getServerAuthContext();
  if (!authContext) {
    logApiError(fnName, 'Not authenticated');
    return null;
  }

  logApiAuth(fnName, {  hasToken: true });

  const result = await apiRequestServer<{ success: boolean }>(
    {
      method: 'DELETE',
      url: buildApiUrl('/api/profile'),
      functionName: fnName
    },
    getServerAuthContext,
    true // require auth
  );

  if (result) {
    invalidateServerProfile(authContext.userId);
    logApiSuccess(fnName, 'Profile deleted successfully');
  }

  return result;
}

/**
 * Server action for creating a profile - called from client components
 * Simplified wrapper that uses automatic authentication
 */
export async function createProfile(data: {
  firstName: string;
  firstNameLocalized?: Record<string, string>;
  lastName: string;
  lastNameLocalized?: Record<string, string>;
  displayName?: string;
  displayNameLocalized?: Record<string, string>;
  bio?: string;
  bioLocalized?: Record<string, string>;
  avatarUrl?: string;
  coverUrl?: string;
  /** The API takes the email from the signed-in account */
  email?: string;
  timezone?: string;
}) {
  return createProfileAPI(data);
}

/**
 * Upload avatar photo for the current authenticated user
 * PUT /api/profile/avatar
 * Server action that handles FormData upload with proper authentication
 */
export async function uploadProfileAvatar(formData: FormData): Promise<Profile | null> {
  const fnName = 'uploadProfileAvatar';

  const authContext = await getServerAuthContext();
  if (!authContext) {
    logApiError(fnName, 'Not authenticated');
    return null;
  }

  logApiAuth(fnName, {  hasToken: true });

  // FormData is handled differently - we need to make the request directly
  // instead of using apiRequestServer which expects JSON
  const apiUrl = buildApiUrl('/api/profile/avatar');

  try {
    const response = await fetch(apiUrl, {
      method: 'PUT',
      headers: {
        'Authorization': `Bearer ${authContext.accessToken || ''}`,
      },
      body: formData,
    });

    if (!response.ok) {
      logApiError(fnName, `HTTP ${response.status}: ${response.statusText}`);
      return null;
    }

    const result = await response.json();
    invalidateServerProfile(authContext.userId);
    logApiSuccess(fnName, 'Avatar uploaded successfully');
    return result as Profile;
  } catch (error) {
    logApiError(fnName, 'Upload failed', error);
    return null;
  }
}

/**
 * Upload cover photo for the current authenticated user
 * PUT /api/profile/cover
 * Server action that handles FormData upload with proper authentication
 */
export async function uploadProfileCover(formData: FormData): Promise<Profile | null> {
  const fnName = 'uploadProfileCover';

  const authContext = await getServerAuthContext();
  if (!authContext) {
    logApiError(fnName, 'Not authenticated');
    return null;
  }

  logApiAuth(fnName, {  hasToken: true });

  // FormData is handled differently - we need to make the request directly
  const apiUrl = buildApiUrl('/api/profile/cover');

  try {
    const response = await fetch(apiUrl, {
      method: 'PUT',
      headers: {
        'Authorization': `Bearer ${authContext.accessToken || ''}`,
      },
      body: formData,
    });

    if (!response.ok) {
      logApiError(fnName, `HTTP ${response.status}: ${response.statusText}`);
      return null;
    }

    const result = await response.json();
    invalidateServerProfile(authContext.userId);
    logApiSuccess(fnName, 'Cover uploaded successfully');
    return result as Profile;
  } catch (error) {
    logApiError(fnName, 'Upload failed', error);
    return null;
  }
}

// Note: Functions that call client-side callbacks (like setProfile)
// have been moved to profiles-client.ts to avoid server/client conflicts
export interface VideosAccountStatus {
  /** Banned on the videos platform (admin decision; their Auth account is not affected) */
  banned: boolean;
  /** The ban's reason, when banned */
  reason: string | null;
  /** An admin deleted their videos data; restorable for 30 days, and nothing can be changed meanwhile (#701) */
  pendingDeletion: boolean;
}

const ACTIVE: VideosAccountStatus = { banned: false, reason: null, pendingDeletion: false };

/**
 * Whether the signed-in user may use the videos platform. api-videos answers
 * GET /api/profile with 403 `videos_banned` for a banned user and 403
 * `videos_account_pending_deletion` while an admin deletion of their videos
 * data is pending (a ban wins).
 */
export async function getVideosAccountStatus(): Promise<VideosAccountStatus> {
  const authContext = await getServerAuthContext();
  if (!authContext?.accessToken) return ACTIVE;
  try {
    const res = await fetch(buildApiUrl('/api/profile'), {
      headers: { Authorization: `Bearer ${authContext.accessToken}` },
      cache: 'no-store',
    });
    if (res.status !== 403) return ACTIVE;
    const body = (await res.json().catch(() => ({}))) as { code?: string; ban?: { reason?: string | null } };
    if (body.code === VIDEOS_BANNED_CODE) return { ...ACTIVE, banned: true, reason: body.ban?.reason ?? null };
    if (body.code === VIDEOS_ACCOUNT_PENDING_DELETION_CODE) return { ...ACTIVE, pendingDeletion: true };
    return ACTIVE;
  } catch (error) {
    logger.warn('[getVideosAccountStatus] Could not read the account state', { error: error instanceof Error ? error.message : String(error) });
    return ACTIVE;
  }
}
