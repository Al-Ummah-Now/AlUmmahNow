/**
 * List Watch History
 * GET /api/watch-history
 * Returns the authenticated user's watch history
 */

import { AuthenticatedRoute, AppContext } from "../../base";
import { z } from "zod";
import { listWatchHistoryRows, readWatchHistoryEntries } from "./user-entries";
import { addAuthToSchema } from "../../lib/openapi-auth";
import type {
  WatchHistoryEntry,
  WatchHistoryResponse,
  WatchHistoryListRequest
} from "@al-ummah/shared-types";
import { logger } from '../../lib/logger';
import { creditOnly } from "../../lib/credits";
import { withChannelNames, withLiveVideoFields } from "../../lib/watch-history";
import { matchesSearch, searchWords, SEARCH_WINDOW } from "../../lib/watch-history-search";

// Request query parameters schema
const ListWatchHistoryQuery = z.object({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(100)
    .default(20)
    .describe("Number of entries to return (default: 20, max: 100)"),
  cursor: z
    .string()
    .max(12)
    .regex(/^[0-9]+$/)
    .optional()
    .describe("Cursor for pagination"),
  completed: z
    .enum(["true", "false"])
    .transform((value) => value === "true")
    .optional()
    .describe("Filter by completion status"),
  q: z
    .string()
    .max(200)
    .optional()
    .describe("Search: entries whose title (any language) or channel name holds every word; the newest 200 entries are searched"),
  sort: z
    .enum(["newest", "oldest", "alphabetical"])
    .default("newest")
    .describe("Sort order (default: newest)"),
});

// Response schema
const WatchHistoryEntrySchema = z.object({
  id: z.string(),
  userId: z.string(),
  videoId: z.string(),
  videoTitle: z.string(),
  videoTitleLocalized: z.record(z.string(), z.string()).optional().describe("The video's current title per language (e.g. { en, ar }); show the page language's, else videoTitle"),
  videoThumbnail: z.string().optional(),
  madeForKids: z.boolean().optional(),
  videoDuration: z.number(),
  channelId: z.string(),
  channelName: z.string(),
  firstWatchedAt: z.string(),
  lastWatchedAt: z.string(),
  watchCount: z.number(),
  progress: z.number(),
  completed: z.boolean(),
  percentageWatched: z.number(),
});

const WatchHistoryResponseSchema = z.object({
  entries: z.array(WatchHistoryEntrySchema),
  total: z.number(),
  hasMore: z.boolean(),
  cursor: z.string().optional(),
  searched: z.number().optional().describe("With q: how many of the newest entries were searched (at most 200)"),
});

export class ListWatchHistory extends AuthenticatedRoute {
  schema = addAuthToSchema(
    {
      tags: ["Watch History"],
      summary: "List user's watch history",
      description:
        "Returns paginated list of videos watched by the authenticated user, sorted by most recent by default.",
      request: {
        headers: z.object({
          channelId: z.string().optional().nullable(),
        }),
        query: ListWatchHistoryQuery,
      },
      responses: {
        "200": {
          description: "Watch history entries retrieved successfully",
          content: {
            "application/json": {
              schema: WatchHistoryResponseSchema,
            },
          },
        },
        "400": {
          description: "Invalid query parameters",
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
    const { channelId } = request.headers;

    const userId = this.getUserId(c);

    const { query } = request;
    const { limit, cursor, completed, sort } = query;

    try {
      // From the listing alone: only the entries of this page are read
      let rows = await listWatchHistoryRows(c.env.watch_history, userId);

      // Apply completed filter if specified
      if (completed !== undefined) {
        rows = rows.filter((row) => row.completed === completed);
      }

      // Sort entries
      switch (sort) {
        case "newest":
          rows.sort((a, b) => Date.parse(b.lastWatchedAt) - Date.parse(a.lastWatchedAt));
          break;
        case "oldest":
          rows.sort((a, b) => Date.parse(a.lastWatchedAt) - Date.parse(b.lastWatchedAt));
          break;
        case "alphabetical": {
          // The one order the listing does not know: titles are in the entries
          const entries = await readWatchHistoryEntries(c.env.watch_history, rows);
          const byId = new Map(rows.map((row) => [row.id, row]));
          rows = entries
            .sort((a, b) => a.videoTitle.localeCompare(b.videoTitle))
            .map((entry) => ({ ...byId.get(entry.id)!, entry }));
          break;
        }
      }

      const startIndex = cursor ? parseInt(cursor, 10) : 0;
      const endIndex = startIndex + limit;
      const words = searchWords(query.q);

      if (words.length > 0) {
        // Search: the newest entries with their live titles and channel names, filtered, then paged
        const window = await readWatchHistoryEntries(c.env.watch_history, rows.slice(0, SEARCH_WINDOW));
        const { entries: live, opens } = await withLiveVideoFields(c.env, userId, await withChannelNames(c.env.channels, window));
        creditOnly(c, opens);
        const found = live.filter((entry) => matchesSearch(entry, words));
        const hasMore = endIndex < found.length;
        const response: WatchHistoryResponse & { searched: number } = {
          entries: found.slice(startIndex, endIndex),
          total: found.length,
          hasMore,
          cursor: hasMore ? String(endIndex) : undefined,
          searched: window.length,
        };
        return c.json(response, 200);
      }

      // Apply pagination
      const { entries: paginatedEntries, opens } = await withLiveVideoFields(
        c.env,
        userId,
        await withChannelNames(c.env.channels, await readWatchHistoryEntries(c.env.watch_history, rows.slice(startIndex, endIndex))),
      );
      creditOnly(c, opens);
      const hasMore = endIndex < rows.length;
      const nextCursor = hasMore ? String(endIndex) : undefined;

      const response: WatchHistoryResponse = {
        entries: paginatedEntries,
        total: rows.length,
        hasMore,
        cursor: nextCursor,
      };

      return c.json(response, 200);
    } catch (error) {
      logger.error("Error listing watch history:", error);
      return c.json(
        {
          error: "Failed to retrieve watch history",
          details: error instanceof Error ? error.message : String(error),
        },
        500
      );
    }
  }
}
