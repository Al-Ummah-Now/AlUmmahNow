/**
 * Clear Watch History
 * DELETE /api/watch-history
 * Removes all watch history entries for the authenticated user
 */

import { AuthenticatedRoute, AppContext } from "../../base";
import { z } from "zod";
import { addAuthToSchema } from "../../lib/openapi-auth";
import { logger } from '../../lib/logger';

const ClearResponseSchema = z.object({
  deleted: z.number().describe("Number of entries deleted"),
  message: z.string(),
});

export class ClearWatchHistory extends AuthenticatedRoute {
  schema = addAuthToSchema(
    {
      tags: ["Watch History"],
      summary: "Clear all watch history",
      description:
        "Removes all watch history entries for the authenticated user.",
      responses: {
        "200": {
          description: "Watch history cleared successfully",
          content: {
            "application/json": {
              schema: ClearResponseSchema,
            },
          },
        },
        "401": {
          description: "Unauthorized - Authentication required",
        },
        "500": {
          description: "Internal server error",
        },
      },
    },
    "required"
  );

  async handle(c: AppContext) {
    const request = await this.getValidatedData<typeof this.schema>();

    const userId = this.getUserId(c);

    try {
      // Every key of this user's prefix, a page at a time (R2 deletes up to 1000 keys at once)
      const bucket: R2Bucket = c.env.watch_history;
      let deleted = 0;
      let cursor: string | undefined;
      do {
        const page: R2Objects = await bucket.list({ prefix: `${userId}:`, cursor, limit: 1000 });
        const keys = page.objects.map((object) => object.key);
        if (keys.length) await bucket.delete(keys);
        deleted += keys.length;
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);

      return c.json(
        {
          deleted,
          message: `Successfully cleared ${deleted} watch history ${
            deleted === 1 ? "entry" : "entries"
          }`,
        },
        200
      );
    } catch (error) {
      logger.error("Error clearing watch history:", error);
      return c.json(
        {
          error: "Failed to clear watch history",
          details: error instanceof Error ? error.message : String(error),
        },
        500
      );
    }
  }
}
