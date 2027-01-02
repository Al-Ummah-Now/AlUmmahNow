import { z } from 'zod';
import { can, channelRoleOf, communityFileTooLarge, COMMUNITY_UPLOAD_LIMITS, type Channel } from '@al-ummah/shared-types';
import { AuthenticatedRoute, AppContext } from '../../base';
import { requireSecret } from '../../lib/env-helpers';
import { cleanPicture } from '../../lib/media/clean-picture';
import { ownImagePath, putPicture } from '../../lib/media/imageFiles';
import { postImageFolder } from '../../lib/community/postMedia';
import { addAuthToSchema } from '../../lib/openapi-auth';
import { validateImageMagicBytes, readFileHeader } from '../../lib/security/magic-bytes';
import { generateUniqueFilename } from '../../lib/security/filename-sanitize';
import { logger } from '../../lib/logger';
import { getChannelObject } from './post-comment-helpers';
import { apiError } from '../../lib/api-error';
import { answerMayNameClear } from '../../middleware/blur-guard';
import { recordImageOwner } from '../../lib/csam/imageOwners';
import { gifInfo } from '../../lib/media/gif-info';
import { communityUploadLimitsNow } from '../../lib/platform/limits';
import { imagesOrigin } from '../../lib/brand';

const Str = (opts: { description: string }) => z.string().openapi(opts);

export class UploadCommunityPostGif extends AuthenticatedRoute {
  schema = addAuthToSchema({
    tags: ['Community'],
    summary: 'Upload GIF for community post',
    description: 'Upload a single GIF for a community post. Returns URL for uploaded GIF.',
    request: {
      headers: z.object({
        channelId: Str({ description: "User's selected channel ID" }).optional().nullable(),
      }),
      body: {
        content: {
          'multipart/form-data': {
            schema: z.object({
              gif: z.any().describe(`GIF file (admin-set size limit, by default ${COMMUNITY_UPLOAD_LIMITS.gifBytes / (1024 * 1024)} MB; GET /api/community/upload-limits)`),
            }),
          },
        },
      },
    },
    responses: {
      200: {
        description: 'GIF uploaded successfully',
        content: {
          'application/json': {
            schema: z.object({
              success: z.boolean(),
              gif: z.object({
                url: z.string(),
                width: z.number(),
                height: z.number(),
                duration: z.number(),
              }),
            }),
          },
        },
      },
      413: {
        description: 'The GIF is over the size limit',
        content: {
          'application/json': {
            schema: z.object({
              error: z.string(),
              code: z.literal('file_too_large'),
              fileName: z.string(),
              size: z.number(),
              maxBytes: z.number(),
            }),
          },
        },
      },
      400: {
        description: 'Invalid request',
        content: {
          'application/json': {
            schema: z.object({
              error: z.string(),
            }),
          },
        },
      },
    },
  }, 'required');

  async handle(c: AppContext): Promise<Response> {
    try {
      const userId = this.getUserId(c);

      const request = await this.getValidatedData<typeof this.schema>();
      const { channelId } = request.headers;

      // Verify channel ownership
      const channelData = await getChannelObject(c.env.channels, channelId);

      if (!channelData) {
        return c.json({ error: 'Channel not found' }, 404);
      }

      const channel = (await channelData.json()) as Channel;
      // The owner, and channel admins and editors (logo, favicon, post images; #1213, SS2)
      if (!can(channelRoleOf(channel as never, userId), 'post.manage') && !can(channelRoleOf(channel as never, userId), 'channel.edit')) {
        return c.json({ error: 'You may not upload images for this channel' }, 403);
      }

      // Parse multipart form data
      const formData = await c.req.formData();
      const file = formData.get('gif');

      if (!file || !(file instanceof File)) {
        return c.json({ error: 'No GIF file provided' }, 400);
      }

      // Size limit shared with the web composer: the admin setting (#1430), 30 s cache
      const tooLarge = communityFileTooLarge('gif', file.name, file.size, await communityUploadLimitsNow(c.env));
      if (tooLarge) return apiError(c, 413, tooLarge.code, { ...tooLarge });

      // SECURITY: Validate file type using magic bytes (not just Content-Type header)
      try {
        const fileHeader = await readFileHeader(file, 12);
        const magicByteResult = validateImageMagicBytes(fileHeader, file.type);

        if (!magicByteResult.isValid) {
          logger.warn('[SECURITY] GIF upload rejected: invalid file signature', {
            userId,
            channelId,
            providedType: file.type,
            fileName: file.name,
            error: magicByteResult.error,
          });

          return c.json({
            error: magicByteResult.error || 'Invalid GIF file format'
          }, 400);
        }

        // Verify it's actually a GIF (not just any valid image)
        if (magicByteResult.detectedMimeType !== 'image/gif') {
          logger.warn('[SECURITY] GIF upload rejected: file is not a GIF', {
            userId,
            channelId,
            providedType: file.type,
            detectedType: magicByteResult.detectedMimeType,
            fileName: file.name,
          });

          return c.json({
            error: `Invalid file type. Expected GIF but detected ${magicByteResult.detectedFormat || 'unknown format'}`
          }, 400);
        }

        // Log if Content-Type header doesn't match
        if (magicByteResult.mimeTypeMismatch) {
          logger.warn('[SECURITY] GIF upload: MIME type mismatch', {
            userId,
            channelId,
            providedType: file.type,
            detectedType: magicByteResult.detectedMimeType,
            fileName: file.name,
          });
        }
      } catch (error) {
        logger.error('[SECURITY] GIF magic byte validation error', { error, userId, channelId });
        return c.json({
          error: 'Failed to validate GIF file'
        }, 500);
      }

      // Get Bunny.net credentials
      const key = await requireSecret(c.env.image_storage_key, 'image_storage_key');

      // SECURITY: Sanitize filename to prevent path traversal attacks
      const sanitizedFilename = generateUniqueFilename(file.name, {
        allowedExtensions: ['.gif'],
        toLowerCase: true,
      });

      const path = ownImagePath(c.env, `${postImageFolder(channelId)}${sanitizedFilename}`);

      logger.debug('[SECURITY] GIF file validated and sanitized', {
        userId,
        channelId,
        originalName: file.name,
        sanitizedName: sanitizedFilename,
        fileSize: file.size,
      });

      // The GIF's own size and play time (the post keeps them; the card's shape follows them)
      const bytes = new Uint8Array(await file.arrayBuffer());
      const info = gifInfo(bytes);
      const picture = cleanPicture(bytes);
      if (!info || !picture) {
        logger.warn('[community] GIF upload refused: not a well-formed GIF', { userId, channelId, fileSize: file.size });
        return c.json({ error: 'Invalid GIF file format' }, 400);
      }

      // Upload to Bunny.net
      const uploaded = await putPicture(c.env, path, picture, key);

      if (!uploaded) {
        return c.json({ error: 'Failed to upload GIF' }, 500);
      }

      const { width, height, duration } = info;

      // Who uploaded it (a CSAM match maps the image to its uploader; lib/csam/imageOwners.ts)
      answerMayNameClear(c, { ownerId: userId });
      await recordImageOwner(c.env, `${imagesOrigin(c.env)}${path}`, { kind: 'post_image', ownerId: userId, channelId });
      return c.json({
        success: true,
        gif: {
          url: `${imagesOrigin(c.env)}${path}`,
          width,
          height,
          duration,
        },
      });

    } catch (error) {
      logger.error('Error uploading community post GIF:', error);
      return c.json({
        error: error instanceof Error ? error.message : 'Failed to upload GIF',
      }, 500);
    }
  }
}
