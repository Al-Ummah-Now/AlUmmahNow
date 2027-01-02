/**
 * A Worker that can write video records moves their version in the index with every write.
 *
 * Lists and playlists keep what they show of a video, and use it while the version in `content_ownership` is the one it
 * was kept with (apps/api-videos/src/lib/videoCards.ts). A writer that leaves that version behind leaves an old answer
 * standing: a hidden comment still counted, a changed category still listed (found in the review of #3130). So the
 * bucket is wrapped once where a Worker's events come in, and no function that writes has to remember the index.
 *
 * Every Worker with an R2 binding to the videos bucket is in WORKERS below, either with the places that wrap its env, or
 * with the only files that may write to the bucket and why those need no wrapper. This fails for a Worker that is not
 * there, for a place that no longer wraps, and for a write in another file of an unwrapped Worker.
 *
 * Usage: node --experimental-strip-types scripts/ci/check-video-writers.ts
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

interface Wrapped {
  /** What has to be in which file, by what it is for. Spaces and line breaks count as one space. */
  wraps: { file: string; what: string; has: string }[];
}
interface Unwrapped {
  /** The bucket's binding, and the files that may write to it */
  binding: string;
  writes: string[];
  why: string;
}

const API = 'apps/api-videos/src/index.ts';
const ADMIN = 'apps/admin-api/src/index.ts';
const PROCESSOR = 'apps/processor/src/index.ts';

export const WORKERS: Record<string, Wrapped | Unwrapped> = {
  'api-videos': {
    wraps: [
      { file: API, what: 'the wrapper', has: 'return withSearchSync(withDiscoveryVisibilityWrites(env), ctx);' },
      { file: API, what: 'crons', has: 'async function scheduled(controller: ScheduledController, plainEnv: AppBindings, ctx: ExecutionContext): Promise<void> { const env = indexedEnv(plainEnv, ctx);' },
      { file: API, what: 'queues', has: 'async function handleQueueBatch(batch: MessageBatch<unknown>, plainEnv: AppBindings, ctx: ExecutionContext): Promise<void> { const env = indexedEnv(plainEnv, ctx);' },
      { file: API, what: 'requests', has: 'app.fetch(resolved.request, withSearchSync(timedBindings(env), ctx), ctx)' },
      { file: 'apps/api-videos/src/endpoints/video/tus/tusProxy.ts', what: 'the upload gate', has: 'withSearchSync(withDiscoveryVisibilityWrites(tenantObjectEnv(state, env)), state)' },
    ],
  },
  'admin-api': {
    wraps: [
      { file: ADMIN, what: 'the wrapper', has: 'return withIndexedVideos(withDiscoveryVisibilityWrites(env),' },
      { file: ADMIN, what: 'crons', has: 'async function scheduled(controller: ScheduledController, env: AdminBindings, ctx: ExecutionContext): Promise<void> { env = indexedEnv(env);' },
      { file: ADMIN, what: 'queues', has: 'handleQueueBatch(batch, indexedEnv(env))' },
      { file: ADMIN, what: 'requests', has: 'app.fetch(request, timedBindings(indexedEnv(env)), ctx)' },
    ],
  },
  processor: {
    wraps: [
      { file: PROCESSOR, what: 'the wrapper', has: 'return withIndexedVideos(env,' },
      { file: PROCESSOR, what: 'crons', has: 'ctx: { waitUntil(p: Promise<unknown>): void }): Promise<void> { env = indexedEnv(env);' },
      { file: PROCESSOR, what: 'queues', has: 'async queue(batch: MessageBatch<AlUmmahMessage>, env: QueueEnvironment, ctx?: ExecutionContextLike): Promise<void> { env = indexedEnv(env);' },
      { file: PROCESSOR, what: 'requests', has: 'handleFetch(request, indexedEnv(env), ctx)' },
    ],
  },
  scheduler: {
    binding: 'VIDEOS',
    writes: ['apps/scheduler/src/publisher.ts'],
    why: 'It has no search database. A publish sends the record and its version to the processor, and is tried again until that is queued.',
  },
  'websocket-server': {
    binding: 'VIDEOS',
    writes: ['apps/websocket-server/src/view-counter.ts'],
    why: 'It counts views, many a minute. They go into the index row on their own, and are not a new version on purpose: nothing else of the video changed.',
  },
  web: {
    binding: 'videos',
    writes: ['apps/web/src/app/og/[kind]/[file]/route.ts'],
    why: 'It stores pictures for shared links under og/, never a record.',
  },
};

/** The videos bucket in every environment: videos, videos-stage, videos-qa */
const VIDEOS_BUCKET = /"bucket_name"\s*:\s*"videos(-[a-z0-9]+)?"/;
const flat = (text: string) => text.replace(/\s+/g, ' ');

/** The apps whose wrangler configs bind the videos bucket. */
export function boundApps(root: string): string[] {
  return readdirSync(join(root, 'apps')).filter((app) => {
    const dir = join(root, 'apps', app);
    return statSync(dir).isDirectory() && readdirSync(dir).some((f) => /^wrangler.*\.(jsonc?|toml)$/.test(f) && VIDEOS_BUCKET.test(readFileSync(join(dir, f), 'utf8')));
  }).sort();
}

function sources(dir: string, out: string[] = []): string[] {
  for (const name of existsSync(dir) ? readdirSync(dir) : []) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (!/^(node_modules|dist|__tests__|tests?)$/.test(name)) sources(path, out);
    } else if (/\.tsx?$/.test(name) && !/\.(test|spec)\.tsx?$/.test(name)) out.push(path);
  }
  return out;
}

/** Files of an app that name the binding and write to a bucket. */
function writersOf(root: string, app: string, binding: string): string[] {
  const named = new RegExp(`\\b${binding}\\b|[vV]ideoBucket`);
  const write = /\b(?:\w*[bB]ucket|videos|VIDEOS)\??\s*\.(?:put|delete)\(/;
  return sources(join(root, 'apps', app, 'src')).filter((path) => {
    const text = readFileSync(path, 'utf8');
    return named.test(text) && write.test(text);
  }).map((path) => relative(root, path)).sort();
}

export function check(root: string, workers: Record<string, Wrapped | Unwrapped> = WORKERS): string[] {
  const problems: string[] = [];
  const bound = boundApps(root);
  for (const app of bound) {
    const worker = workers[app];
    if (!worker) {
      problems.push(`apps/${app} binds the videos bucket: wrap its env with withIndexedVideos (packages/shared-types/src/search/indexed-videos.ts) where its events come in, and name the places here`);
    } else if ('wraps' in worker) {
      for (const { file, what, has } of worker.wraps) if (!existsSync(join(root, file)) || !flat(readFileSync(join(root, file), 'utf8')).includes(has)) problems.push(`${file}: ${what} no longer go through the wrapper that moves a video's version (expected: ${has})`);
    } else {
      for (const file of writersOf(root, app, worker.binding)) if (!worker.writes.includes(file)) problems.push(`${file} may write to the videos bucket of a Worker that is not wrapped. ${worker.why}`);
    }
  }
  for (const app of Object.keys(workers)) if (!bound.includes(app)) problems.push(`apps/${app} no longer binds the videos bucket: take it out of WORKERS`);
  return problems;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const problems = check(process.cwd());
  for (const problem of problems) process.stderr.write(`${problem}\n`);
  if (problems.length) process.exit(1);
  process.stdout.write(`Video writers: ${Object.keys(WORKERS).length} Workers bind the videos bucket, each moves the version of what it writes\n`);
}
