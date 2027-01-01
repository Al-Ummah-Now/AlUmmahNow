/** Runs in the browser before React starts (Next's instrumentation-client file). */
import { noteInsideApp } from '@/lib/ads/inside-app';
import { installChunkRetry, type ChunkRuntime } from '@/lib/chunk-loading/retry';

declare const __webpack_require__: ChunkRuntime | undefined;

if (typeof __webpack_require__ === 'function') installChunkRetry(__webpack_require__);
noteInsideApp();
