import { z } from "zod";
import { AdminRoute } from "../../base/AdminRoute";
import { AppContext } from "../../base/types";
import { initializeAllIndices, rebuildIndex, getIndexStats } from "../../lib/initializeIndices";
import { logger } from "../../lib/logger";

const IndexOperationResponseSchema = z.object({
  success: z.boolean(),
  message: z.string(),
  stats: z.object({
    indices: z.array(z.object({
      name: z.string(),
      lastUpdated: z.string(),
      count: z.number(),
      stale: z.boolean(),
    })),
    totalVideos: z.number(),
    totalVideosCounted: z.boolean(),
  }).optional(),
});

/**
 * Admin endpoint to initialize or rebuild video section indices
 * Uses AdminRoute base class for automatic admin role validation
 */
export class IndexOperations extends AdminRoute {
  schema = {
    tags: ["Video Sections", "Admin"],
    summary: "Manage Video Section Indices",
    description: "Admin endpoint to initialize, rebuild, or check status of video section indices. Requires admin or moderator role.",
    request: {
      query: z.object({
        operation: z.enum(['initialize', 'rebuild', 'status']).describe("Operation to perform"),
        indexType: z.enum(['recent', 'popular', 'trending', 'categories', 'all']).optional().describe("Specific index to rebuild (for rebuild operation)"),
        period: z.enum(['all', 'monthly', 'weekly', 'daily']).optional().describe("Period for popular index rebuild"),
      }),
    },
    responses: {
      "200": {
        description: "Operation completed successfully",
        content: {
          "application/json": {
            schema: IndexOperationResponseSchema,
          },
        },
      },
      "401": {
        description: "Unauthorized - authentication required",
        content: {
          "application/json": {
            schema: z.object({
              success: z.boolean(),
              error: z.string(),
            }),
          },
        },
      },
      "403": {
        description: "Forbidden - admin access required",
        content: {
          "application/json": {
            schema: z.object({
              success: z.boolean(),
              error: z.string(),
            }),
          },
        },
      },
      "500": {
        description: "Internal server error (with the error class, for admins)",
        content: {
          "application/json": {
            schema: z.object({
              success: z.boolean(),
              error: z.string(),
              errorClass: z.string(),
            }),
          },
        },
      },
    },
  };

  async handle(c: AppContext) {
    try {
      const userId = this.getUserId(c);
      logger.debug('[IndexOperations] Processing request', { userId, path: c.req.path });

      // Get validated data
      const data = await this.getValidatedData<typeof this.schema>();
      const { operation, indexType, period } = data.query;

      const videoBucket = c.env.videos;

      switch (operation) {
        case 'initialize':
          // Start initialization in background
          c.executionCtx.waitUntil(
            initializeAllIndices(videoBucket, c.env.SEARCH_DB).catch(err =>
              logger.error("[IndexOperations] Failed to initialize indices", { error: err })
            )
          );

          return c.json({
            success: true,
            message: "Index initialization started in background. This may take several minutes.",
          });

        case 'rebuild':
          if (indexType === 'all') {
            // Rebuild all indices
            c.executionCtx.waitUntil(
              initializeAllIndices(videoBucket, c.env.SEARCH_DB).catch(err =>
                logger.error("[IndexOperations] Failed to rebuild all indices", { error: err })
              )
            );

            return c.json({
              success: true,
              message: "Rebuilding all indices in background. This may take several minutes.",
            });
          } else if (indexType) {
            // Rebuild specific index
            c.executionCtx.waitUntil(
              rebuildIndex(videoBucket, c.env.SEARCH_DB, indexType, period).catch(err =>
                logger.error(`[IndexOperations] Failed to rebuild ${indexType} index`, { error: err })
              )
            );

            return c.json({
              success: true,
              message: `Rebuilding ${indexType} index in background.`,
            });
          } else {
            return c.json({
              success: false,
              error: "Index type required for rebuild operation",
            }, 400);
          }

        case 'status':
          // Get current index statistics
          const stats = await getIndexStats(videoBucket, c.env.SEARCH_DB);

          return c.json({
            success: true,
            message: "Index status retrieved",
            stats,
          });

        default:
          return c.json({
            success: false,
            error: "Invalid operation",
          }, 400);
      }
    } catch (error) {
      // The class and stack make the next failure diagnosable (#191); the body is for admins only
      const errorClass = error instanceof Error ? error.name || error.constructor?.name || "Error" : typeof error;
      logger.error("[IndexOperations] Error in admin index operations", {
        operation: c.req.query("operation"),
        errorClass,
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      });
      return c.json(
        {
          success: false,
          error: error instanceof Error ? error.message : "Internal server error",
          errorClass,
        },
        500
      );
    }
  }
}
