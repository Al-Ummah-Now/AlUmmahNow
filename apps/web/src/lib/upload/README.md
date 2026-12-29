# Batch Upload System

This directory contains the core utilities for handling batch video uploads with resumable TUS protocol support.

## Implemented Files ✅

### 1. `TusParallelManager.ts`
**Purpose**: Manages concurrent TUS uploads with concurrency control (1-5 parallel uploads)

**Key Features**:
- Creates and manages TUS upload instances
- Respects concurrency limits with automatic queueing
- Pause/resume/cancel individual uploads
- Automatic resume from previous uploads (if browser crashed/closed)
- One upload at a time on a slow line
- Event callbacks for progress, success, and errors

**Usage**:
```typescript
import { TusParallelManager } from '@/lib/upload/TusParallelManager';

const manager = new TusParallelManager(3); // Max 3 concurrent uploads

// Create upload
const upload = manager.createUpload(
  'video-id-123',
  file,
  tusConfig,
  {
    onProgress: (id, uploaded, total) => {
      console.log(`Progress: ${(uploaded/total*100).toFixed(2)}%`);
    },
    onSuccess: (id) => {
      console.log('Upload complete!');
    },
    onError: (id, error) => {
      console.error('Upload failed:', error);
    }
  }
);

// Start upload (queues if concurrency limit reached)
await manager.start('video-id-123');

// Pause/resume/cancel
manager.pause('video-id-123');
await manager.resume('video-id-123');
manager.cancel('video-id-123');

// Adjust concurrency on-the-fly
manager.setConcurrencyLimit(5); // Increase to 5 parallel uploads
```

### 2. `UploadOptimizer.ts`
**Purpose**: Dynamically optimizes upload settings based on device capabilities and network conditions

**Key Features**:
- Device capability detection (desktop/tablet/mobile)
- Memory monitoring (uses Performance Memory API when available)
- Bandwidth estimation (network connection type + real measurements)
- Optimal concurrency calculation (1-5 based on device + network)
- Optimal chunk size calculation (1MB-10MB)
- Batch size recommendations

**Usage**:
```typescript
import { UploadOptimizer } from '@/lib/upload/UploadOptimizer';

const optimizer = new UploadOptimizer();

// Get optimal settings
const concurrency = optimizer.getOptimalConcurrency(); // 1-5
const chunkSize = optimizer.getOptimalChunkSize(); // 16MB-50MB (memory-bound)
const batchSize = optimizer.getRecommendedBatchSize(); // Max videos to upload

// Check if device can handle batch upload
if (!optimizer.canHandleBatchUpload(10)) {
  alert('Your device may not have enough memory for 10 concurrent uploads');
}

// Monitor during upload
optimizer.updateBandwidth(bytesTransferred);
const bandwidth = optimizer.getCurrentBandwidth(); // bytes/sec

// Get device info
const capabilities = optimizer.getDeviceCapabilities();
console.log({
  isDesktop: capabilities.isDesktop,
  isMobile: capabilities.isMobile,
  cores: capabilities.cores,
  hasWebWorker: capabilities.hasWebWorker
});

// Get memory usage
const memory = optimizer.getMemoryUsage();
console.log({
  used: memory.used,
  available: memory.available,
  usagePercent: memory.usagePercent
});
```

## Files to Be Implemented 🚧

### 3. `BatchUploadManager.ts` (TODO)
**Purpose**: High-level manager for batch upload queue

**Responsibilities**:
- Upload queue state management (Map of UploadQueueItems)
- File validation (type, size, count)
- Metadata management (shared/individual)
- Integration with TusParallelManager and UploadOptimizer
- Progress tracking and aggregation
- Error handling and retry logic
- Event emission for UI updates

**Planned API**:
```typescript
import { BatchUploadManager } from '@/lib/upload/BatchUploadManager';

const manager = new BatchUploadManager({
  maxConcurrent: 3,
  maxRetries: 3,
  autoProceed: true
});

// Add files to queue
await manager.addFiles(files, sharedMetadata);

// Start processing queue
await manager.startProcessing();

// Listen to events
manager.on('progress', (progress) => {
  console.log(`Total: ${progress}%`);
});

manager.on('item-complete', (videoId) => {
  console.log(`Video ${videoId} uploaded!`);
});

manager.on('all-complete', () => {
  console.log('All uploads complete!');
});

// Pause/resume individual items
manager.pauseItem(itemId);
await manager.resumeItem(itemId);

// Get queue state
const items = manager.getQueueItems();
const progress = manager.getTotalProgress();
```

## Integration with Backend

### API Endpoint: `POST /api/videos/upload/batch/initiate`
**Location**: `apps/api-videos/src/endpoints/video/uploadBatchInitiate.ts`

**Request**:
```typescript
{
  videos: Array<{
    title: string;
    description?: string;
    fileSize: number;
    mimeType: string;
    isPublic: boolean;
    tags?: string;
  }>;
  sharedMetadata?: {
    channelId?: string;
    category?: string;
    isPublic?: boolean;
  };
}
```

**Response**:
```typescript
{
  success: true;
  result: Array<{
    videoId: string;
    tusEndpoint: string;
    tusHeaders: {
      AuthorizationSignature: string;
      AuthorizationExpire: string;
      LibraryId: string;
      VideoId: string;
    };
    expiresAt: string;
    chunkSize: number;
    resumable: boolean;
  }>;
}
```

## Type Definitions

All types are defined in `@al-ummah/shared-types/src/upload.ts`:

- `UploadStatus`: Upload states (pending, initiating, uploading, paused, processing, completed, failed, cancelled)
- `UploadQueueItem`: Individual upload item in queue
- `UploadQueueState`: Complete queue state
- `QueueSettings`: User preferences for queue management
- `TusConfig`: TUS upload configuration
- `TusCallbacks`: Event callbacks for TUS uploads
- `DeviceCapabilities`: Device capability information
- `BatchUploadConfig`: Configuration options

## Performance Considerations

### Memory Management
- Each upload uses chunked reading (default 5MB chunks)
- Total memory usage: ~50MB per concurrent upload
- Mobile devices limited to 1-3 concurrent uploads
- Desktop/tablets support up to 5 concurrent uploads

### Network Optimization
- Chunk size adapts to bandwidth (1MB on slow networks, 10MB on fast)
- Concurrent upload count adapts to network quality
- Automatic retry with exponential backoff
- TUS protocol supports resumption from any point

### Browser Compatibility
- Requires modern browser with TUS support
- Uses Performance Memory API when available
- Falls back to conservative estimates on older browsers
- Web Worker support enhances performance but is optional

## Testing

### Unit Tests (TODO)
```
__tests__/TusParallelManager.test.ts
__tests__/UploadOptimizer.test.ts
__tests__/BatchUploadManager.test.ts
```

### Integration Tests (TODO)
```
__tests__/integration.test.ts
```

## Next Steps

1. Implement `BatchUploadManager.ts`
2. Create React components in `apps/web/src/components/upload/`:
   - `MultiFileSelector.tsx`
   - `BatchMetadataEditor.tsx`
   - `UploadQueueView.tsx`
   - `UploadQueueItem.tsx`
3. Create React hook: `apps/web/src/hooks/useBatchUpload.ts`
4. Write comprehensive tests
5. Update upload config constants

## References

- **Implementation Plan**: `/docs/features/03-batch-upload.md`
- **Implementation Status**: `/docs/features/03-batch-upload-IMPLEMENTATION-STATUS.md`
- **TUS Protocol**: https://tus.io/protocols/resumable-upload.html
- **Bunny.net Stream API**: https://docs.bunny.net/reference/video_createvideo

## Slow and broken internet (AUN-959)

A file always goes on from the byte the server has. What the server keeps: `docs/media-delivery/SLOW-UPLOADS.md`.

| File | What it does |
|---|---|
| `resilient-tus.ts` | One upload. Asks the server for the offset (HEAD) before every send, tries again for as long as the page is open, and stops only for a real reason |
| `line.ts` | Piece size for this line, how long silence is waited for, when the line counts as slow |
| `line-memory.ts` | How fast the line was and how long it stays up between breaks, kept when the page is closed |
| `network-wake.ts` | The waits between tries (0, 1, 4, 10, 20, 40, 80, 160, then 300 s; at most 20 s while no connection comes about at all), and the wake-up when the internet is back |
| `time-left.ts` | "About 12 minutes left": rounded steps that do not jump |
| `row-view.ts` | The words, icon, bar and buttons of every state, for the batch, the single form and unfinished uploads |
| `same-upload.ts` | Whether a file may go on in an upload the server already has: only when that one is of the same file |
| `resume-store.ts`, `unfinished.ts` | What a closed page left: kept 14 days in this browser, listed again on the upload page |
| `finish-by.ts` | The last day to finish a paused upload; nothing is said when nothing is removed |

- **A lost connection never ends an upload.** Network errors, 5xx, 408 and 429 wait and try again. The row says "waiting for internet" from the fourth failed try, or at once when the browser knows it is offline.
- **A lower offset is not an error.** When the server has less than was sent, the upload goes on from there, at the same address. The percentage never goes back.
- **HEAD never makes a new upload.** `ResilientHttpStack` answers tus-js-client with 423 for HEAD 5xx, 429, 408 and 401, and for the first four 404/410. After that `GET /api/videos/upload/resume/:videoId` opens the same video again. The file starts again only when the server really lost it.
- **Never two files in one video.** An upload goes on in the server upload it made itself. In an earlier one of the video it goes on only when size and content hash match (the server's hash, else the one kept in this browser), or without a hash when size and original name match. Otherwise it starts from 0 in the same video. In the queue another file is refused: "Choose the same video file to continue." (`same-upload.ts`)
- **Pieces fit the line.** A break costs the whole piece on its way: the server gets a piece only when its last byte is there. So a piece is at most 10 s of sending at the measured speed, and at most a twelfth of the time the line stays up between breaks (mean of the last 8); the smaller wins. On a slow line it is also at most a sixteenth of the file: the first breaks come before their rhythm is known, and closing the page costs the piece on its way. Never under the server's `minChunkSize` (64 KiB when absent) or over 50 MB. The `chunkSize` a server recommends is not a limit: for Bunny it is 5 MB, and a fast line would be slower with that (see "Chunk size"). Pieces grow with a line that stays up; after two minutes of sending without a break the breaks are forgotten. On a good line (from 375 kB/s) the next piece is at once what the speed allows.
- **The line is remembered** (`line-memory.ts`, localStorage, one day): its speed and its breaks. A page opened again starts with fitting pieces. In a browser that knows nothing yet, the first piece is the smallest one: it measures the line. On a line known to be slow, videos go one at a time from the start.
- **A browser sends a broken request again by itself** (Chromium) and tells the page nothing. On a slow line a piece that took 1.25 times its usual time counts as such a break.
- **Silence is a lost connection.** No byte and no answer for 45 s (longer for a slow line) ends the request and tries again. The question where the upload is waits only 10 s: the browser may ask it over another connection that died with the first. The access token and a new session are given up after 30 s, so one dead connection never holds the upload. After the last byte of a file the server hands the whole file over and answers only then (15 to 45 s and more for Bunny): on a good line that wait may last three minutes, and its time is not taken for the line's speed.
- **One video at a time on a slow line** (under 250 kB/s for 10 s). "Slow" shows after a minute and goes after a good minute.
- **Signed out.** The token is renewed by itself. Only when there is none does the row ask the person to sign in; it goes on by itself afterwards.
- **Another tab.** A page that is sending says so in `resume-store.ts` (`sendingAt`), so no other tab asks about that upload: HEAD would end its running piece.

Browser tests: `e2e/themes/slow-uploads.spec.ts`, over `scripts/slow-line`.

## Chunk size

Measured on QA (2026-11-09, one 150 MB file, sequential PATCHes from a home connection; MB/s per file, two rounds):

| chunk | requests | round 1 | round 2 | 3 files in parallel (100 MB each, aggregate) |
|------:|---------:|--------:|--------:|------:|
| 5 MB  | 30 | 8.6 | 9.5 / 9.4 | 19.1 |
| 10 MB | 15 | –   | 10.5 / 9.1 | – |
| 25 MB | 6  | 13.7 | 13.7 / 7.5 | – |
| 50 MB | 3  | 8.0 | 15.8 / 9.6 | 24.7 |
| 90 MB | 2  | 1.3 | – | – |

50 MB is the default (`DEFAULT_TUS_CHUNK_SIZE`; the optimizer lowers it to 16 MB+ when memory is tight). Above that, requests near the Workers 100 MB body limit ran far slower.
