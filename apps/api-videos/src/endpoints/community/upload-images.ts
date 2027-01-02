import { z } from 'zod';
import { can, channelRoleOf, communityFileTooLarge, COMMUNITY_REQUEST_MAX_BYTES, COMMUNITY_UPLOAD_LIMITS, type Channel } from '@al-ummah/shared-types';
import { apiError } from '../../lib/api-error';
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
import { answerMayNameClear } from '../../middleware/blur-guard';
import { recordImageOwner } from '../../lib/csam/imageOwners';
import { communityUploadLimitsNow } from '../../lib/platform/limits';
import { imagesOrigin } from '../../lib/brand';

const MAX_IMAGES = 10;
const ALLOWED_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];

const Str = (opts: { description: string }) => z.string().openapi(opts);

export class UploadCommunityPostImages extends AuthenticatedRoute {
  schema = addAuthToSchema({
    tags: ['Community'],
    summary: 'Upload images for community posts',
    description: 'Upload up to 10 images for a community post. Returns URLs for uploaded images.',
    request: {
      headers: z.object({
        channelId: Str({ description: "User's selected channel ID" }).optional().nullable(),
      }),
      body: {
        content: {
          'multipart/form-data': {
            schema: z.object({
              images: z.any().describe(`Image files (up to 10, admin-set size limit each, by default ${COMMUNITY_UPLOAD_LIMITS.imageBytes / (1024 * 1024)} MB; GET /api/community/upload-limits)`),
            }),
          },
        },
      },
    },
    responses: {
      200: {
        description: 'Images uploaded successfully',
        content: {
          'application/json': {
            schema: z.object({
              success: z.boolean(),
              images: z.array(z.object({
                url: z.string(),
                width: z.number(),
                height: z.number(),
                size: z.number(),
                mimeType: z.string(),
              })),
            }),
          },
        },
      },
      413: {
        description: 'An image is over its size limit (file_too_large, with fileName and size), or all of them together are over COMMUNITY_REQUEST_MAX_BYTES (payload_too_large)',
        content: {
          'application/json': {
            schema: z.object({
              error: z.string(),
              code: z.enum(['file_too_large', 'payload_too_large']),
              fileName: z.string().optional(),
              size: z.number().optional(),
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

      // The whole request first: never more than one request may carry (Content-Length, before reading the body)
      const declared = Number(c.req.header('Content-Length'));
      if (Number.isFinite(declared) && declared > COMMUNITY_REQUEST_MAX_BYTES) {
        return apiError(c, 413, 'payload_too_large', { error: `Images of one post can be up to ${COMMUNITY_REQUEST_MAX_BYTES} bytes together`, maxBytes: COMMUNITY_REQUEST_MAX_BYTES });
      }

      // Parse multipart form data
      const formData = await c.req.formData();
      const files: File[] = [];

      // Collect all image files
      for (const [key, value] of formData.entries()) {
        if (key === 'images' || key.startsWith('images[')) {
          if (value instanceof File) {
            files.push(value);
          }
        }
      }

      // Validate number of files
      if (files.length === 0) {
        return c.json({ error: 'No images provided' }, 400);
      }
      if (files.length > MAX_IMAGES) {
        return c.json({ error: `Maximum ${MAX_IMAGES} images allowed` }, 400);
      }

      // Size limit shared with the web composer: the admin setting (#1430, read once), checked before anything is stored
      const limits = await communityUploadLimitsNow(c.env);
      for (const file of files) {
        const tooLarge = communityFileTooLarge('image', file.name, file.size, limits);
        if (tooLarge) return apiError(c, 413, tooLarge.code, { ...tooLarge });
      }
      const total = files.reduce((sum, file) => sum + file.size, 0);
      if (total > COMMUNITY_REQUEST_MAX_BYTES) {
        return apiError(c, 413, 'payload_too_large', { error: `Images of one post can be up to ${COMMUNITY_REQUEST_MAX_BYTES} bytes together`, maxBytes: COMMUNITY_REQUEST_MAX_BYTES });
      }

      // Get Bunny.net credentials
      const key = await requireSecret(c.env.image_storage_key, 'image_storage_key');

      const uploadedImages: Array<{
        url: string;
        width: number;
        height: number;
        size: number;
        mimeType: string;
      }> = [];

      // Upload each image
      for (const file of files) {
        // SECURITY: Validate file type using magic bytes
        try {
          const fileHeader = await readFileHeader(file, 12);
          const magicByteResult = validateImageMagicBytes(fileHeader, file.type);

          if (!magicByteResult.isValid) {
            logger.warn('[SECURITY] Image upload rejected: invalid file signature', {
              userId,
              channelId,
              providedType: file.type,
              fileName: file.name,
              error: magicByteResult.error,
            });

            return c.json({
              error: magicByteResult.error || 'Invalid image file format'
            }, 400);
          }

          // Log if Content-Type header doesn't match detected format
          if (magicByteResult.mimeTypeMismatch) {
            logger.warn('[SECURITY] Image upload: MIME type mismatch', {
              userId,
              channelId,
              providedType: file.type,
              detectedType: magicByteResult.detectedMimeType,
              fileName: file.name,
            });
          }
        } catch (error) {
          logger.error('[SECURITY] Magic byte validation error', { error, userId, channelId });
          return c.json({
            error: 'Failed to validate image file'
          }, 500);
        }

        const picture = cleanPicture(await file.arrayBuffer());
        if (!picture) return c.json({ error: 'Invalid image file format' }, 400);

        // SECURITY: Sanitize filename to prevent path traversal attacks
        const sanitizedFilename = generateUniqueFilename(file.name, {
          allowedExtensions: ['.jpg', '.jpeg', '.png', '.gif', '.webp'],
          toLowerCase: true,
        });

        const path = ownImagePath(c.env, `${postImageFolder(channelId)}${sanitizedFilename}`);

        logger.debug('[SECURITY] Image file validated and sanitized', {
          userId,
          channelId,
          originalName: file.name,
          sanitizedName: sanitizedFilename,
          fileSize: file.size,
        });

        // Upload to Bunny.net
        const uploaded = await putPicture(c.env, path, picture, key);

        if (!uploaded) {
          return c.json({ error: `Failed to upload image: ${file.name}` }, 500);
        }

        // Get image dimensions (if available from browser)
        let width = 0;
        let height = 0;

        // Try to get dimensions from Image API (if available)
        try {
          // Note: In Workers environment, we don't have Image API
          // Dimensions should be provided by frontend or extracted server-side
          // For now, we'll set default values and let frontend provide them
          width = 1200;
          height = 800;
        } catch (err) {
          // Fallback dimensions
          width = 1200;
          height = 800;
        }

        // Who uploaded it (a CSAM match maps the image to its uploader; lib/csam/imageOwners.ts)
        answerMayNameClear(c, { ownerId: userId });
        await recordImageOwner(c.env, `${imagesOrigin(c.env)}${path}`, { kind: 'post_image', ownerId: userId, channelId });
        uploadedImages.push({
          url: `${imagesOrigin(c.env)}${path}`,
          width,
          height,
          size: picture.bytes.byteLength,
          mimeType: picture.type,
        });
      }

      return c.json({
        success: true,
        images: uploadedImages,
      });

    } catch (error) {
      logger.error('Error uploading community post images:', error);
      return c.json({
        error: error instanceof Error ? error.message : 'Failed to upload images',
      }, 500);
    }
  }
}
