import { Str } from '../../lib/chanfana-params';
import { z } from 'zod';
import { addAuthToSchema } from '../../lib/openapi-auth';
import { ChannelSectionTypeSchema } from '../../lib/channelSectionSchemas';
import { applySectionOrder, readSectionOrder } from '../../lib/channelSectionOrder';
import R2Repository from '../../lib/r2Repo';
import { Channel, ChannelSection, ChannelSectionView } from '@al-ummah/shared-types';
import { transformChannelSectionToView, transformChannelSectionsToView } from '../../lib/transformations';
import { withoutOffSections } from '../../lib/channelSectionRules';
import { logger } from '../../lib/logger';
import { OptionalAuthRoute, AppContext } from '../../base';

export class ChannelSectionsList extends OptionalAuthRoute {
  schema = addAuthToSchema(
    {
      tags: ['Channel Sections'],
      summary: 'List all sections for a channel',
      description: `
        Retrieves all channel sections ordered by position (ascending).

        **Public Access:**
        - Public channels: All sections visible to everyone
        - Private channels: Only visible to channel owner (requires auth)

        **Filtering:**
        - Optional \`type\` query parameter to filter by section type

        **Pagination:**
        - Cursor-based pagination with configurable limit (default: 20, max: 50)
      `,
      request: {
        headers: z.object({
          channelId: z.string().optional().nullable(),
        }),
        params: z.object({
          channelId: Str({ description: 'Channel ID' }),
        }),
        query: z.object({
          limit: z
            .number()
            .int()
            .min(1)
            .max(50)
            .default(20)
            .describe('Maximum sections to return'),
          cursor: Str({
            description: 'Pagination cursor from previous response',
            required: false,
          }),
          type: ChannelSectionTypeSchema
            .optional()
            .describe('Filter by section type'),
        }),
      },
      responses: {
        '200': {
          description: 'Successfully retrieved channel sections',
          content: {
            'application/json': {
              schema: z.object({
                success: z.boolean().default(true),
                result: z.object({
                  sections: z.array(z.any()), // Will be ChannelSectionView[]
                  pagination: z.object({
                    cursor: z.string(),
                    hasMore: z.boolean(),
                    total: z.number(),
                  }),
                }),
              }),
            },
          },
        },
        '404': {
          description: 'Channel not found',
          content: {
            'application/json': {
              schema: z.object({
                success: z.boolean().default(false),
                error: z.string(),
              }),
            },
          },
        },
      },
    },
    'optional'
  );

  async handle(c: AppContext) {
    const request = await this.getValidatedData<typeof this.schema>();
    const { channelId } = request.params;
    const { limit, cursor, type } = request.query;

    logger.debug(`Listing channel sections for channel ${channelId}`, {
      limit,
      cursor,
      type,
    });

    // Get auth context (optional)
    const auth = c.get('auth');

    // Verify channel exists
    const channelRepo = new R2Repository<Channel>(c.env.channels);
    const channel = await channelRepo.getObject(channelId);

    if (!channel) {
      logger.debug(`Channel not found: ${channelId}`);
      return c.json(
        {
          success: false,
          error: 'Channel not found',
        },
        404
      );
    }

    // Check if channel is deleted (soft delete)
    if (channel.isDeleted) {
      logger.debug(`Channel is deleted: ${channelId}`);
      return c.json(
        {
          success: false,
          error: 'Channel not found',
        },
        404
      );
    }

    // Check if channel is hidden (moderation) - blocks everyone including owner
    if (channel.isHidden) {
      logger.debug(`Channel is hidden: ${channelId}`);
      return c.json(
        {
          success: false,
          error: 'Channel not found',
        },
        404
      );
    }

    // Check if channel is private - only owner can access
    if (channel.isPrivate && channel.userId !== auth?.userId) {
      logger.debug(`Private channel ${channelId} access denied for user ${auth?.userId}`);
      return c.json(
        {
          success: false,
          error: 'Channel not found',
        },
        404
      );
    }

    // List sections with prefix for this channel
    const listResult = await c.env.channel_sections.list({
      prefix: `${channelId}/`,
      limit,
      cursor: cursor || undefined,
    });

    // Fetch full objects
    const sectionsRepo = new R2Repository<ChannelSection>(c.env.channel_sections);
    const sections = await Promise.all(
      listResult.objects.map(async (obj: any) => {
        const section = await sectionsRepo.getObject(obj.key);
        return section;
      })
    );

    // Filter out nulls, deleted, and hidden sections
    let filteredSections = sections.filter((s): s is ChannelSection => {
      if (s === null) return false;
      if (s.isDeleted) return false;
      if (s.isHidden) return false;
      return true;
    });

    filteredSections = await withoutOffSections(c.env, filteredSections);

    // Filter by type if provided
    if (type) {
      filteredSections = filteredSections.filter((s) => s.type === type);
    }

    // Order from the channel's order document (SCALABILITY-AUDIT AV-20);
    // a position is the index among all of the channel's sections
    const positions = new Map(
      applySectionOrder(
        sections.filter((s): s is ChannelSection => s !== null),
        await readSectionOrder(c.env.channel_sections, channelId),
      ).map((s) => [s.id, s.position]),
    );
    filteredSections = filteredSections
      .map((s) => ({ ...s, position: positions.get(s.id) ?? s.position }))
      .sort((a, b) => a.position - b.position);

    // Transform to view models
    const sectionViews = transformChannelSectionsToView(filteredSections, channel);

    logger.debug(`Found ${filteredSections.length} sections for channel ${channelId}`);

    return c.json({
      success: true,
      result: {
        sections: sectionViews,
        pagination: {
          cursor: listResult.truncated ? listResult.cursor : '',
          hasMore: listResult.truncated,
          total: filteredSections.length,
        },
      },
    });
  }
}