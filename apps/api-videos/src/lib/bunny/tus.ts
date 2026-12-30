/**
 * Bunny.net TUS (Tus Resumable Upload Protocol) Integration
 *
 * This module provides utilities for integrating with Bunny.net's native TUS support
 * for resumable video uploads. TUS allows large files to be uploaded in chunks with
 * automatic resume capabilities if the upload is interrupted.
 *
 * @see https://docs.bunny.net/reference/tus-resumable-uploads
 * @see https://tus.io/protocols/resumable-upload.html
 */

import { UPLOAD_SESSION_TTL_SECONDS } from '../uploads/keep';
import { z } from 'zod';
import { logger } from '../logger';
import { bunnyApi, bunnyLibraryForVideo, type BunnyLibrariesEnv, type LibraryHints } from './libraries';
import { tenantMap } from '@al-ummah/shared-types';

/**
 * Generate a TUS authorization signature for Bunny.net video uploads
 *
 * The signature is calculated using SHA-256 hashing with the following formula:
 * sha256(library_id + api_key + expiration_time + video_id)
 *
 * @param libraryId - The Bunny.net Stream library ID
 * @param apiKey - The Bunny.net Stream API key (should be kept secret)
 * @param expirationTime - Unix timestamp when the signature expires
 * @param videoId - The GUID of the video being uploaded
 * @returns Hex-encoded SHA-256 signature
 *
 * @example
 * ```typescript
 * const signature = await generateTUSSignature(
 *   12345,                        // Library ID
 *   'your-api-key',               // API Key (secret)
 *   Math.floor(Date.now() / 1000) + 3600,  // Expires in 1 hour
 *   'abc123-def456-789'           // Video GUID
 * );
 * // Returns: "a1b2c3d4e5f6..."
 * ```
 */
export async function generateTUSSignature(
  libraryId: number,
  apiKey: string,
  expirationTime: number,
  videoId: string
): Promise<string> {
  // Validate inputs
  if (!libraryId || libraryId <= 0) {
    throw new Error('Invalid library ID: must be a positive number');
  }
  if (!apiKey || typeof apiKey !== 'string') {
    throw new Error('Invalid API key: must be a non-empty string');
  }
  if (!expirationTime || expirationTime <= 0) {
    throw new Error('Invalid expiration time: must be a positive Unix timestamp');
  }
  if (!videoId || typeof videoId !== 'string') {
    throw new Error('Invalid video ID: must be a non-empty string');
  }

  // Ensure expiration is in the future (with 5 second tolerance for clock skew)
  const now = Math.floor(Date.now() / 1000);
  if (expirationTime <= now - 5) {
    throw new Error('Expiration time must be in the future');
  }

  // Build the signature string according to Bunny.net's formula
  const signatureString = `${libraryId}${apiKey}${expirationTime}${videoId}`;

  // Use Web Crypto API for SHA-256 hashing (Cloudflare Workers compatible)
  const encoder = new TextEncoder();
  const data = encoder.encode(signatureString);

  try {
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);

    // Convert buffer to hex string
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    const hashHex = hashArray.map(byte => byte.toString(16).padStart(2, '0')).join('');

    return hashHex;
  } catch (error) {
    logger.error('Failed to generate TUS signature:', error);
    throw new Error('Failed to generate TUS signature');
  }
}

/**
 * TUS configuration for client-side upload
 */
export interface TUSUploadConfig {
  /**
   * The TUS endpoint URL for Bunny.net
   */
  tusEndpoint: string;

  /**
   * Headers required for TUS upload authentication
   */
  tusHeaders: {
    /**
     * The authorization signature
     */
    AuthorizationSignature: string;

    /**
     * Unix timestamp when the signature expires
     */
    AuthorizationExpire: string;

    /**
     * The Bunny.net Stream library ID
     */
    LibraryId: string;

    /**
     * The video GUID
     */
    VideoId: string;
  };

  /**
   * ISO 8601 datetime when the upload authorization expires
   */
  expiresAt: string;

  /**
   * Recommended chunk size in bytes (5MB default)
   */
  chunkSize: number;

  /**
   * Whether the upload supports resuming
   */
  resumable: boolean;
}

/**
 * Generate a complete TUS upload configuration for client-side use
 *
 * @param libraryId - The Bunny.net Stream library ID
 * @param apiKey - The Bunny.net Stream API key (secret)
 * @param videoId - The GUID of the video being uploaded
 * @param expirationHours - How many hours until the signature expires (default: 1)
 * @returns Complete TUS configuration object for client
 *
 * @example
 * ```typescript
 * const config = await generateTUSConfig(
 *   12345,
 *   'your-api-key',
 *   'abc123-def456-789',
 *   2  // Expires in 2 hours
 * );
 * // Use config with tus-js-client or similar library
 * ```
 */
export async function generateTUSConfig(
  libraryId: number,
  apiKey: string,
  videoId: string,
  expirationHours: number = 1
): Promise<TUSUploadConfig> {
  // Calculate expiration time
  const now = Math.floor(Date.now() / 1000);
  const expirationTime = now + (expirationHours * 3600);

  // Generate the signature
  const signature = await generateTUSSignature(
    libraryId,
    apiKey,
    expirationTime,
    videoId
  );

  // Create ISO datetime for expiration
  const expiresAt = new Date(expirationTime * 1000).toISOString();

  return {
    tusEndpoint: 'https://video.bunnycdn.com/tusupload',
    tusHeaders: {
      AuthorizationSignature: signature,
      AuthorizationExpire: expirationTime.toString(),
      LibraryId: libraryId.toString(),
      VideoId: videoId,
    },
    expiresAt,
    chunkSize: 5 * 1024 * 1024, // 5MB recommended chunk size
    resumable: true,
  };
}

/**
 * Validate if a TUS upload configuration is still valid
 *
 * @param config - The TUS configuration to validate
 * @returns true if the configuration is still valid, false otherwise
 */
export function isTUSConfigValid(config: TUSUploadConfig): boolean {
  if (!config || !config.expiresAt) {
    return false;
  }

  const expirationTime = new Date(config.expiresAt).getTime();
  const now = Date.now();

  // Check if expired (with 30 second buffer for clock skew)
  return expirationTime > now + 30000;
}

/**
 * TUS proxy session stored in KV.
 *
 * The client never receives Bunny.net credentials; it only gets the opaque
 * session ID and sends it as `tusSessionId` upload metadata to the TUS proxy
 * (/api/videos/tus), which resolves the session and forwards to Bunny.net.
 */
export interface TusProxySession {
  videoId: string;
  userId: string;
  channelId: string;
  tusEndpoint: string;
  tusHeaders: TUSUploadConfig['tusHeaders'];
  expiresAt: string;
  createdAt: string;
  /** Opened by an admin import (wiki TOOLS-ADMIN TA-5, /internal/admin/import/initiate): its TUS create
   *  skips the tier gate (middleware/upload-limits.ts). Only the server writes sessions. */
  adminImport?: true;
  /** The video's uploadRound when the session was issued (uploads/placeholder.ts) */
  uploadRound?: number;
}

const MetadataHeader = z.string().max(4096);
const MetadataEntry = z.tuple([z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), z.base64().optional()]);

/** Parse the TUS header once, so the tier gate and upload proxy agree on every entry. */
export function parseTusMetadata(header: string | null | undefined): Record<string, string> | null {
	const parsed = MetadataHeader.safeParse(header ?? '');
	if (!parsed.success) return null;
	const entries = new Map<string, string>();
	if (parsed.data) {
		for (const pair of parsed.data.split(',')) {
			const parts = pair.trim().split(' ');
			const entry = MetadataEntry.safeParse([parts[0], parts[1]]);
			if (!entry.success || parts.length > 2 || entries.has(entry.data[0])) return null;
			const [key, encoded] = entry.data;
			entries.set(key, encoded ? atob(encoded) : '');
		}
	}
	return Object.fromEntries(entries);
}

/** Only file presentation fields go to Bunny. IDs come from the signed upload headers. */
export function bunnyUploadMetadata(metadata: Record<string, string>): string {
	const filename = metadata.filename;
	const filetype = metadata.filetype;
	return [
		filename && filename.length <= 1024 && ![...filename].some((char) => char.charCodeAt(0) < 32)
			? 'filename ' + btoa(filename) : '',
		filetype && /^[A-Za-z0-9][A-Za-z0-9.+_-]{0,63}\/[A-Za-z0-9][A-Za-z0-9.+_-]{0,127}$/.test(filetype)
			? 'filetype ' + btoa(filetype) : '',
	].filter(Boolean).join(',');
}

/** KV key the TUS proxy uses to resolve a session ID. */
export function getTusSessionKey(tusSessionId: string): string {
  return `tus:session:${tusSessionId}`;
}

/**
 * Per-user index of TUS proxy sessions, `tus:user:<userId>:<sessionId>`, written beside each session
 * with the same lifetime, so an account erasure can find and delete its sessions (#1059).
 */
export function tusUserIndexPrefix(userId: string): string {
  return `tus:user:${userId}:`;
}

/** Index entries of TUS proxy uploads (`tus:upload:<uploadKey>`) carry this after the user prefix. */
export const TUS_UPLOAD_INDEX_MARK = 'upload:';

/**
 * Per-user index of a TUS proxy upload session (`tus:upload:<uploadKey>`, which holds the user id),
 * `tus:user:<userId>:upload:<uploadKey>`, written beside it with the same lifetime.
 */
export function tusUploadIndexKey(userId: string, uploadKey: string): string {
  return `${tusUserIndexPrefix(userId)}${TUS_UPLOAD_INDEX_MARK}${uploadKey}`;
}

/**
 * How long an initiate/resume session stays usable. Written once, read once
 * (by the proxy's POST), so a long life is free. One hour lost the sessions of
 * files queued behind others in a bulk batch before they ever started. The
 * Bunny signature stored with it is not used by the proxy (it signs each
 * request itself), so it may expire long before the session does.
 */
export const TUS_PROXY_SESSION_TTL_SECONDS = UPLOAD_SESSION_TTL_SECONDS;

/**
 * Persist a TUS proxy session and return its ID.
 * Shared by single and batch upload initiation and by upload resume, so all
 * use the same proxy flow.
 */
export async function createTusProxySession(
  kv: KVNamespace,
  params: { videoId: string; userId: string; channelId: string; tusConfig: TUSUploadConfig; adminImport?: boolean; uploadRound?: number },
  ttlSeconds: number = TUS_PROXY_SESSION_TTL_SECONDS
): Promise<string> {
  const tusSessionId = crypto.randomUUID();
  const session: TusProxySession = {
    videoId: params.videoId,
    userId: params.userId,
    channelId: params.channelId,
    tusEndpoint: params.tusConfig.tusEndpoint,
    tusHeaders: params.tusConfig.tusHeaders,
    expiresAt: params.tusConfig.expiresAt,
    createdAt: new Date().toISOString(),
    ...(params.adminImport ? { adminImport: true as const } : {}),
    ...(params.uploadRound ? { uploadRound: params.uploadRound } : {}),
  };

  await Promise.all([
    kv.put(getTusSessionKey(tusSessionId), JSON.stringify(session), { expirationTtl: ttlSeconds }),
    kv.put(`${tusUserIndexPrefix(params.userId)}${tusSessionId}`, '1', { expirationTtl: ttlSeconds }),
  ]);

  logger.debug('[TUS] Proxy session created', {
    tusSessionId,
    videoId: params.videoId,
    userId: params.userId,
  });

  return tusSessionId;
}

/** Takes back a session that was just made (its upload was stopped meanwhile). */
export async function deleteTusProxySession(kv: KVNamespace, userId: string, tusSessionId: string): Promise<void> {
  await kv.delete(getTusSessionKey(tusSessionId));
  await kv.delete(`${tusUserIndexPrefix(userId)}${tusSessionId}`);
}

interface SecretLike { text?(): Promise<string>; get?(): Promise<string> }

/** Library and Bunny GUID of recent uploads, for callers without the record. Pass the record where the id may have changed (uploads/bunny-send.ts) */
const uploadLibraries = tenantMap<string, { libraryId: number; guid: string }>();
function rememberUploadLibrary(videoId: string, libraryId: number, guid: string): void {
  if (uploadLibraries.size >= 500) uploadLibraries.delete(uploadLibraries.keys().next().value as string);
  uploadLibraries.set(videoId, { libraryId, guid });
}

type UploadHints = LibraryHints & { media?: { providers?: { bunny?: { ref?: string; libraryId?: number } } } };

/**
 * Headers for a server-side request to a Bunny TUS upload URL (HEAD, PATCH,
 * POST, DELETE): a fresh 1-hour signature each time, so nothing signed
 * earlier can expire under a long upload. `videoId` is ours; the signature
 * names Bunny's GUID of the video (the same id on videos from before providers).
 */
export async function bunnyTusRequestHeaders(
  env: { 'bunny-stream-key': SecretLike | string; bunny_stream_library_id: SecretLike | string; videos?: R2Bucket },
  videoId: string,
  record?: UploadHints | null,
): Promise<Record<string, string>> {
  // Signed for the library the video was created in (an upload started
  // before a library switch finishes there; lib/bunny/libraries.ts)
  let hints = record;
  let guid = record?.media?.providers?.bunny?.ref;
  if (hints === undefined) {
    const known = uploadLibraries.get(videoId);
    if (known !== undefined) {
      hints = { bunnyLibraryId: known.libraryId };
      guid = known.guid;
    } else if (env.videos) {
      const stored = await env.videos.get(videoId).catch(() => null);
      hints = stored ? ((await stored.json().catch(() => null)) as UploadHints | null) : null;
      guid = hints?.media?.providers?.bunny?.ref;
    }
  }
  const bunnyLibraryId = hints?.media?.providers?.bunny?.libraryId ?? hints?.bunnyLibraryId;
  const { libraryId, apiKey: bunnyKey } = bunnyApi(await bunnyLibraryForVideo(env as BunnyLibrariesEnv, hints ? { ...hints, bunnyLibraryId } : hints));
  const bunnyId = guid ?? videoId;
  if (hints) rememberUploadLibrary(videoId, libraryId, bunnyId);
  const expirationTime = Math.floor(Date.now() / 1000) + 3600;
  const signature = await generateTUSSignature(libraryId, bunnyKey, expirationTime, bunnyId);
  return {
    AuthorizationSignature: signature,
    AuthorizationExpire: expirationTime.toString(),
    LibraryId: libraryId.toString(),
    VideoId: bunnyId,
  };
}
