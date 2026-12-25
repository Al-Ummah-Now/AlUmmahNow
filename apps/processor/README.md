# AlUmmahNowProcessor
Queue Processor Service - Cloudflare Worker for processing AlUmmah queue messages

## Overview

This Cloudflare Worker is designed to consume and process messages from Cloudflare Queues. It supports multiple message types for video platform operations including profile management, channel operations, video interactions, comments, playlists, and subscriptions with built-in retry logic and dead letter queue handling.

## Features

- **Queue Message Processing**: Consumes messages from Cloudflare Queues with configurable batch processing
- **R2 Storage Integration**: Automatically saves all processed messages as JSON to Cloudflare R2 bucket
- **Multiple Message Types**: Supports profile, channel, video, comment, playlist, subscription, and watch history message types
- **Watch History Tracking**: Dedicated R2 buckets for production (`watch-history`) and preview/development (`watch-history-preview`)
- **Error Handling**: Comprehensive error handling with retry logic and dead letter queue support
- **Monitoring**: Built-in health checks and queue status endpoints
- **Environment Support**: Configurable for development, staging, and production environments
- **Type Safety**: Full TypeScript implementation with strict type checking
- **Logging**: Configurable logging with different log levels

## Project Structure

```
├── src/
│   ├── index.ts              # Main worker entry point
│   ├── types.ts              # TypeScript type definitions
│   ├── logger.ts             # Logging utility
│   └── messageProcessor.ts   # Message processing logic
├── wrangler.toml             # Cloudflare Worker configuration
├── package.json              # Dependencies and scripts
├── tsconfig.json            # TypeScript configuration
└── .eslintrc.js             # ESLint configuration
```

## Message Types

The worker supports processing various types of video platform messages:

### Profile Messages
- `ProfileCreate` - User profile creation
- `ProfileUpdate` - User profile updates
- `ProfileDelete` - User profile deletion
- `ProfileView` - Profile view tracking

### Channel Messages
- `ChannelCreate` - Channel creation
- `ChannelUpdate` - Channel updates
- `ChannelDelete` - Channel deletion
- `ChannelView` - Channel view tracking

### Subscription Messages
- `Subscribe` - User subscribes to a channel
- `Unsubscribe` - User unsubscribes from a channel

### Video Messages
- `VideoCreate` - Video upload/creation
- `VideoEdit` - Video editing
- `VideoDelete` - Video deletion
- `VideoView` - Video view tracking
- `VideoLike` - Video like action
- `VideoUnlike` - Video unlike action
- `VideoDislike` - Video dislike action
- `VideoUndislike` - Video undislike action

### Comment Messages
- `CommentCreate` - Comment creation
- `CommentEdit` - Comment editing
- `CommentDelete` - Comment deletion
- `CommentLike` - Comment like action
- `CommentDislike` - Comment dislike action
- `CommentUnlike` - Comment unlike action
- `CommentUndislike` - Comment undislike action

### Playlist Messages
- `PlaylistCreate` - Playlist creation
- `PlaylistEdit` - Playlist editing
- `PlaylistDelete` - Playlist deletion
- `PlaylistAdd` - Add video to playlist
- `PlaylistRemove` - Remove video from playlist
- `PlaylistClone` - Clone existing playlist

### Watch History Messages
- `WatchHistoryUpdate` - Update watch progress and history
- `WatchHistoryDelete` - Delete watch history entry

### Channel Section Messages
- `ChannelSectionCreate` - Channel section creation
- `ChannelSectionUpdate` - Channel section updates
- `ChannelSectionDelete` - Channel section deletion
- `ChannelSectionReorder` - Channel section reordering
- `ChannelSectionView` - Channel section view tracking

### Channel Tab Messages
- `ChannelTabCreate` - Channel tab creation
- `ChannelTabUpdate` - Channel tab updates
- `ChannelTabDelete` - Channel tab deletion
- `ChannelTabReorder` - Channel tab reordering
- `ChannelTabSwitch` - Channel tab switching/engagement

### Example Messages

#### Video View Message
```typescript
{
  id: "msg-123",
  type: MessageType.VideoView,
  timestamp: "2024-09-22T02:07:00Z",
  data: {
    videoId: "video-789",
    userId: "user-123"
  },
  priority: "normal"
}
```

#### Channel Subscription Message
```typescript
{
  id: "msg-456",
  type: MessageType.Subscribe,
  timestamp: "2024-09-22T02:07:00Z",
  data: {
    userId: "user-123",
    channelId: "channel-456"
  },
  priority: "normal"
}
```

#### Comment Creation Message
```typescript
{
  id: "msg-789",
  type: MessageType.CommentCreate,
  timestamp: "2024-09-22T02:07:00Z",
  data: {
    commentId: "comment-101",
    userId: "user-123",
    videoId: "video-789"
  },
  priority: "normal"
}
```

#### Channel Section View Message
```typescript
{
  id: "msg-section-001",
  type: MessageType.ChannelSectionView,
  timestamp: "2025-01-18T10:30:00Z",
  payload: {
    channelId: "channel-456",
    sectionId: "section-789",
    userId: "user-123",
    sectionType: "featured_videos",
    position: 0
  },
  priority: "low"
}
```

#### Channel Tab Switch Message
```typescript
{
  id: "msg-tab-001",
  type: MessageType.ChannelTabSwitch,
  timestamp: "2025-01-18T10:32:00Z",
  payload: {
    channelId: "channel-456",
    tabId: "tab-community",
    userId: "user-123",
    tabType: "community",
    previousTabId: "tab-videos",
    sessionDuration: 180  // seconds spent on previous tab
  },
  priority: "low"
}
```

## Setup and Development

### Prerequisites
- Node.js 18+ 
- npm or yarn
- Cloudflare account with Workers enabled
- Wrangler CLI installed

### Installation

1. Install dependencies:
```bash
npm install
```

2. Login to Cloudflare (if not already logged in):
```bash
npx wrangler login
```

3. Create the required resources in your Cloudflare dashboard:
   - **Queues**: `alummah-messages` (main queue), `alummah-dlq` (dead letter queue)
   - **R2 Buckets**:
     - `al-ummah-now-messages` (for message storage)
     - `watch-history` (production watch history)
     - `watch-history-preview` (preview/development watch history)

### Development

Run the worker locally:
```bash
npm run dev
```

This will start the worker in development mode with hot reloading.

### Testing

Type check the code:
```bash
npm run type-check
```

Lint the code:
```bash
npm run lint
```

Fix linting issues:
```bash
npm run lint:fix
```

Test the queue functionality by sending a test message (development only):
```bash
curl -X POST http://localhost:8787/queue/test
```

### Deployment

Deploy to staging:
```bash
npm run deploy:staging
```

Deploy to production:
```bash
npm run deploy
```

## Configuration

### Environment Variables

- `ENVIRONMENT`: Current environment (development, staging, production)
- `LOG_LEVEL`: Logging level (debug, info, warn, error)

### Queue and Storage Configuration

The worker is configured to:
- Process up to 10 messages per batch
- Wait up to 30 seconds before processing a partial batch
- Retry failed messages up to 3 times
- Send unprocessable messages to dead letter queue
- Automatically save all messages as JSON to R2 bucket `al-ummah-now-messages`

### Message Storage Structure

Messages are saved to R2 with the following key structure:
```
year-month-dayThour-min-sec.id
```

Examples:
- `2024-09-22T10-30-45.msg-123`
- `2024-09-22T15-45-30.msg-456`
- `2024-09-22T08-15-20.msg-789`

## API Endpoints

### Health Check
```
GET /health
```
Returns the worker health status.

### Queue Status
```
GET /queue/status
```
Returns the current queue processing status.

### Test Message (Development Only)
```
POST /queue/test
```
Sends a test message to the queue for testing purposes.

## Replaying lost site counters (#1477)

From 2026-11-13 (D-SEO-9) until #1476 was deployed, `CounterBatch` dropped every `site` increment, so
site visits and short link clicks never reached `analytics_daily`. `src/lib/site-replay.ts` rebuilds
them from the R2 message archive (`MESSAGES_BUCKET`):

```bash
# from apps/processor; cutoff = deploy time of the first processor version with #1476, less 60 s
node scripts/site-replay/run.mjs --env qa --cutoff 2026-11-16T03:00:00Z          # dry run: counts per day
node scripts/site-replay/run.mjs --env qa --cutoff 2026-11-16T03:00:00Z --apply  # write
```

- Serves `scripts/site-replay/worker.ts` with `wrangler dev --remote` from a generated config that binds
  only the archive bucket and the notifications D1 of that env: nothing is deployed, no queue consumer.
- Reads only keys whose listing metadata says `ClientAnalyticsEvent` (prod archives every type; the
  others are never opened) and keeps only the counter increments of `visit` / `short_link` records.
  A record carrying a user id (pseudonym or erased marker) is skipped.
- Idempotent: each site and day is one D1 transaction guarded by a marker row (`metric = 'replay'`,
  `dim = 'aun-1477'`, value = events added); a second run writes nothing. The reports ignore that metric.
- Messages received at or after the cutoff were counted live and are left alone.

A refused counter increment (unknown entity type, bad key or value) is now logged as an error
(`Analytics increment refused`) instead of being dropped silently.

## Error Handling

The worker implements comprehensive error handling:

1. **Validation Errors**: Messages with invalid structure are not retried and sent directly to DLQ
2. **Processing Errors**: Temporary failures are retried up to 3 times
3. **Unexpected Errors**: Caught and logged with retry logic
4. **Dead Letter Queue**: Failed messages after max retries are sent to DLQ for manual review
5. **Unknown message types** are not retried (a retry cannot make them work).

### Time limits of model calls

The runtime ends a queue run after 15 minutes without a log line, so no model call may wait for ever.

| Call | Limit |
|---|---|
| Text moderation, kids check, categories (`moderation/ai.ts` `runModel`) | 2 minutes |
| Caption and title translation (Workers AI) | 2 minutes; no call of a step starts after 5 minutes |
| DeepL | 30 seconds, then Workers AI takes over |
| Title suggestion in Studio | 1 minute |
| Transcription, one chunk of at most 10 minutes | 3 minutes |
| Review of images and videos | `docs/specs/VIDEO-REVIEW.md` §4, §8 |

A call that ran out of time is an error the job retries like any other. A batch of the videos queue shares
one run: a message not started within 7 minutes goes back as a new message, at no retry (`src/model-time.ts`).

### Dead letters (`src/dlq`)

The processor also consumes its environment's DLQ (`al-ummah-now-dlq`, `-stage`, `-qa`).
Each message is:

- logged as `[DLQ] Message dead-lettered` with `alert: "queue_dead_letter"` (search Workers Logs for it), and
- stored in the `dead_letters` table of `NOTIFICATIONS_DB` (migration `0004_dead_letters.sql`, kept 30 days).

Internal endpoints (header `X-API-Key: <INTERNAL_API_KEY>`):

- `GET /dlq?limit=50&all=1`: newest dead letters (`all=1` includes replayed ones)
- `POST /dlq/replay` with `{"id": "<dead letter id>"}`: re-sends the original message to the videos
  queue once (the row is claimed first). Moderation scans and truncated bodies cannot be replayed.

Query directly: `wrangler d1 execute al-ummah-now-notifications-qa --remote --command "SELECT type_name, count(*) FROM dead_letters GROUP BY 1"`.

`scripts/release/queue-budget.ts` checks queue writes per minute and DLQ writes for a window; the E2E workflow runs it after each run.

## Monitoring and Observability

- Structured logging with configurable log levels
- Processing time tracking
- Batch processing statistics
- Health check endpoints for monitoring systems

## Contributing

1. Ensure TypeScript compiles without errors: `npm run type-check`
2. Ensure code passes linting: `npm run lint`
3. Test locally: `npm run dev`
4. Deploy to staging first: `npm run deploy:staging`

## License

MIT
