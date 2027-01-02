/**
 * A Worker that can write video records moves their version in the index with every write.
 *
 * Lists and playlists keep what they show of a video, and use it while the version in `content_ownership` is the one it
 * was kept with (apps/api-videos/src/lib/videoCards.ts). A writer that leaves that version behind leaves an old answer
 * standing: a hidden comment still counted, a changed category still listed (found in the review of #3130). So the
 * bucket is wrapped once where a Worker's events come in, and no function that writes has to remember the index.
 *
 * Every Worker with an R2 binding to the videos bucket is in WORKERS below, either with the places that wrap its env, or
 * with every place that names the bucket and why what it writes needs no wrapper. This reads the code without its comments
 * and fails for
 *  - a Worker that is not there, whatever the format of its config;
 *  - a place that no longer wraps, and any other use of the env as it came in;
 *  - a class its entry file gives to the runtime (a Durable Object, a WorkerEntrypoint) that is not listed: it gets an
 *    env of its own, past the wrapper;
 *  - a new place that names the bucket in an unwrapped Worker, under whatever name it goes on from there.
 * It does not follow values: what a listed place hands the bucket to is for the review.
 *
 * Usage: node --experimental-strip-types scripts/ci/check-video-writers.ts
 */
import ts from 'typescript';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

interface Wrapped {
  /** What has to be in which file, by what it is for. Spaces and line breaks count as one space. */
  wraps: { file: string; what: string; has: string }[];
  /** Classes the entry file exports, each with an env of its own */
  classes: string[];
}
interface Unwrapped {
  /** The bucket's binding, and how often each file names it */
  binding: string;
  names: Record<string, number>;
  classes: string[];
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
    classes: ['TusUploadGate'],
  },
  'admin-api': {
    wraps: [
      { file: ADMIN, what: 'the wrapper', has: 'return withIndexedVideos(withDiscoveryVisibilityWrites(env),' },
      { file: ADMIN, what: 'crons', has: 'async function scheduled(controller: ScheduledController, env: AdminBindings, ctx: ExecutionContext): Promise<void> { env = indexedEnv(env, ctx);' },
      { file: ADMIN, what: 'queues', has: 'handleQueueBatch(batch, indexedEnv(env))' },
      { file: ADMIN, what: 'requests', has: 'app.fetch(request, timedBindings(indexedEnv(env, ctx)), ctx)' },
    ],
    classes: [],
  },
  processor: {
    wraps: [
      { file: PROCESSOR, what: 'the wrapper', has: 'return withIndexedVideos(env,' },
      { file: PROCESSOR, what: 'crons', has: 'ctx: { waitUntil(p: Promise<unknown>): void }): Promise<void> { env = indexedEnv(env, ctx);' },
      { file: PROCESSOR, what: 'queues', has: 'async queue(batch: MessageBatch<AlUmmahMessage>, env: QueueEnvironment, ctx?: ExecutionContextLike): Promise<void> { env = indexedEnv(env, ctx);' },
      { file: PROCESSOR, what: 'requests', has: 'handleFetch(request, indexedEnv(env, ctx), ctx)' },
    ],
    classes: [],
  },
  scheduler: {
    binding: 'VIDEOS',
    names: { 'apps/scheduler/src/index.ts': 1, 'apps/scheduler/src/types.ts': 1 },
    classes: ['SchedulerLock'],
    why: 'It has no search database. A publish sends the record and its version to the processor, and is tried again until that is queued.',
  },
  'websocket-server': {
    binding: 'VIDEOS',
    names: { 'apps/websocket-server/src/websocket.ts': 1, 'apps/websocket-server/src/lib/video-access.ts': 3 },
    classes: ['WebSocketDurableObject'],
    why: 'It counts views, many a minute. They go into the index row on their own, and are not a new version on purpose: nothing else of the video changed. video-access.ts only reads.',
  },
  web: {
    binding: 'videos',
    names: { 'apps/web/src/app/og/[kind]/[file]/route.ts': 2 },
    classes: [],
    why: 'It stores pictures for shared links under og/, never a record.',
  },
};

/** The name in a config, JSON or TOML, and the videos bucket in every environment: videos, videos-stage, videos-qa */
const VIDEOS_BUCKET = /["']?bucket_name["']?\s*[:=]\s*["']videos(-[a-z0-9]+)?["']/;
const CONFIG = /^wrangler.*\.(jsonc?|toml)$/;
/** The name of an env that was not wrapped yet, in the files that wrap it */
const PLAIN_ENV = 'plainEnv';

const configsOf = (dir: string): string[] => readdirSync(dir).filter((f) => CONFIG.test(f)).map((f) => readFileSync(join(dir, f), 'utf8'));

/** The apps whose wrangler configs bind the videos bucket. */
export function boundApps(root: string): string[] {
  return readdirSync(join(root, 'apps')).filter((app) => {
    const dir = join(root, 'apps', app);
    return statSync(dir).isDirectory() && configsOf(dir).some((text) => VIDEOS_BUCKET.test(text));
  }).sort();
}

const isSource = (name: string) => /\.[mc]?[jt]sx?$/.test(name) && !/(\.(test|spec)\.[mc]?[jt]sx?|\.d\.ts)$/.test(name);

function sources(dir: string, out: string[] = []): string[] {
  for (const name of existsSync(dir) ? readdirSync(dir) : []) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (!/^(node_modules|dist|__tests__|tests?)$/.test(name)) sources(path, out);
    } else if (isSource(name)) out.push(path);
  }
  return out;
}

const parse = (path: string, text = readFileSync(path, 'utf8')) => ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);

/** The code's tokens, one after the other: no comments, and however its lines are broken. */
function tokensOf(file: ts.SourceFile): string[] {
  const tokens: string[] = [];
  const visit = (node: ts.Node): void => {
    // A comment before a token is no part of it; documentation is a child of what it documents
    if (ts.isJSDoc(node)) return;
    const children = node.getChildren(file);
    if (children.length) children.forEach(visit);
    else if (node.getWidth(file)) tokens.push(node.getText(file));
  };
  visit(file);
  return tokens;
}
const spaceless = (text: string) => text.replace(/\s+/g, '');

/** How often the code names the binding: `x.name`, `x['name']`, `{ name } = x`, or a declaration of it. */
function namesOf(file: ts.SourceFile, binding: string): number {
  let count = 0;
  const visit = (node: ts.Node): void => {
    if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === binding) {
      const { parent } = node;
      if (ts.isPropertyAccessExpression(parent) && parent.name === node && ENV.test(parent.expression.getText(file))) count++;
      else if (ts.isElementAccessExpression(parent) && parent.argumentExpression === node && ENV.test(parent.expression.getText(file))) count++;
      else if (ts.isBindingElement(parent) && (parent.propertyName ?? parent.name) === node && ENV.test(sourceOf(parent)?.getText(file) ?? '')) count++;
      else if (ts.isPropertySignature(parent) && /\bR2Bucket\b/.test(parent.type?.getText(file) ?? '')) count++;
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return count;
}
/** What a Worker's bindings are read from: `env`, `this.env`, `c.env`, `getCloudflareContext()`, … */
const ENV = /env|bindings|context/i;
/** What `{ name } = source` or `({ name }: Source)` takes the binding from */
function sourceOf(element: ts.BindingElement): ts.Node | undefined {
  const owner = element.parent.parent;
  return ts.isVariableDeclaration(owner) ? owner.initializer : ts.isParameter(owner) ? owner.type : undefined;
}

/** Classes that the entry file exports (by the custom of a capital), and `*` for an export that names nothing. */
function entryClasses(root: string, app: string): string[] {
  const dir = join(root, 'apps', app);
  const mains = new Set(configsOf(dir).flatMap((text) => [...text.matchAll(/^\s*["']?main["']?\s*[:=]\s*["']([^"']+)["']/gm)].map((m) => m[1]!)));
  const names = new Set<string>();
  for (const main of mains) {
    if (!existsSync(join(dir, main))) continue;
    for (const statement of parse(join(dir, main)).statements) {
      const exported = ts.canHaveModifiers(statement) && ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      if (ts.isExportDeclaration(statement) && !statement.isTypeOnly) {
        if (!statement.exportClause || !ts.isNamedExports(statement.exportClause)) names.add('*');
        else for (const element of statement.exportClause.elements) if (!element.isTypeOnly) names.add(element.name.text);
      } else if (exported && ts.isClassDeclaration(statement) && statement.name) names.add(statement.name.text);
      else if (exported && ts.isVariableStatement(statement)) for (const { name } of statement.declarationList.declarations) names.add(name.getText());
    }
  }
  return [...names].filter((name) => name === '*' || (/^[A-Z]/.test(name) && /[a-z]/.test(name))).sort();
}

export function check(root: string, workers: Record<string, Wrapped | Unwrapped> = WORKERS): string[] {
  const problems: string[] = [];
  const bound = boundApps(root);
  for (const app of bound) {
    const worker = workers[app];
    if (!worker) {
      problems.push(`apps/${app} binds the videos bucket: wrap its env with withIndexedVideos (packages/shared-types/src/search/indexed-videos.ts) where its events come in, and name the places here`);
      continue;
    }
    for (const name of entryClasses(root, app)) if (!worker.classes.includes(name)) problems.push(`apps/${app} exports ${name === '*' ? 'everything of another file' : name} from its entry file: a class there gets an env of its own. Wrap that env, then name the class here`);
    if ('wraps' in worker) {
      for (const file of new Set(worker.wraps.map((wrap) => wrap.file))) {
        const wraps = worker.wraps.filter((wrap) => wrap.file === file);
        const tokens = existsSync(join(root, file)) ? tokensOf(parse(join(root, file))) : [];
        const code = spaceless(tokens.join(''));
        for (const { what, has } of wraps) if (!code.includes(spaceless(has))) problems.push(`${file}: ${what} no longer go through the wrapper that moves a video's version (expected: ${has})`);
        const wrapped = wraps.reduce((count, { has }) => count + has.split(PLAIN_ENV).length - 1, 0);
        const plain = tokens.filter((token) => token === PLAIN_ENV).length;
        if (plain > wrapped) problems.push(`${file} uses ${PLAIN_ENV} ${plain - wrapped} more times than to wrap it: a job that gets it writes past the index`);
      }
    } else {
      const src = sources(join(root, 'apps', app, 'src'));
      for (const path of src) {
        const text = readFileSync(path, 'utf8');
        const count = text.includes(worker.binding) ? namesOf(parse(path, text), worker.binding) : 0;
        const file = relative(root, path);
        const known = worker.names[file] ?? 0;
        if (count > known) problems.push(`${file} names the videos bucket ${count} times, ${known} are known. This Worker is not wrapped: ${worker.why} If that is true of the new place, count it here`);
      }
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
