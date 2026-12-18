/**
 * Real Bunny uploads on QA/stage are capped (owner, 2026-11-12: a full QA run made 200-300 real
 * uploads and ~9,000 videos piled up in the shared test library, slowing stage encodes).
 *
 * Shared run videos. With E2E_SHARED_RUN_VIDEOS=1 (release-e2e.yml's encode part, QA/stage only)
 * the config's global setup uploads ONE set of clips for the whole run (landscape40, vertical,
 * square: one creator, one channel), before any test, and its teardown deletes them for good
 * (DataScope.cleanup: trash, then the permanent delete with the Bunny video, then the account).
 * Specs that only need a ready video read them with runVideo() instead of uploading their own,
 * so retries, workers and browser projects never multiply uploads. Everywhere else (the local
 * stack, a run without the flag) runVideos() is null and specs upload their own as before.
 *
 * Every real upload is recorded in E2E_RUN_RESOURCES_FILE ("video <id>"): the builders do it for
 * theirs, trackRunUploads(page) for uploads a spec makes through the upload page. The workflow's
 * upload cap counts that file.
 */
import { chromium, test, type Page } from '@playwright/test';
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, statSync, writeFileSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DataScope, ProviderUploadError, recordResource, refreshUser, type CreatedVideo } from './builders';
import { skipVendorDegraded } from './encode';
import { releaseEnv } from './targets';
import type { WebUser } from './web-session';

export const RUN_VIDEO_CLIPS = ['landscape40', 'vertical', 'square'] as const;
export type RunVideoClip = (typeof RUN_VIDEO_CLIPS)[number];
export interface RunVideos {
  channelId: string;
  videos: Record<RunVideoClip, CreatedVideo>;
  /**
   * The clips' owner session: a worker whose wait timed out asks, as the owner, whether a clip is
   * still encoding (a video that is not ready is 404 to anyone else). Refresh tokens rotate, so
   * whoever refreshes writes the new pair back under a lock (runOwner); the teardown deletes with
   * the latest. The file lives in the runner's temp directory, never in an artifact.
   */
  owner?: RunOwner;
  /**
   * Set instead of the videos when Bunny failed the clips' upload twice in the global setup
   * (builders.ts ProviderUploadError): the specs that need them skip with this reason (#929).
   */
  unavailable?: string;
  /** The upload failure was Bunny's (vendor-rules.ts): the specs skip without blocking */
  unavailableVendor?: boolean;
}

interface RunOwner {
  accessToken: string;
  refreshToken?: string;
  /** When accessToken was issued (ms) */
  at: number;
}

/** Refreshed well inside the access token's lifetime (15 minutes on QA). */
const OWNER_REFRESH_AFTER_MS = 5 * 60_000;
/** A lock older than this was left by a crashed worker. */
const LOCK_STALE_MS = 60_000;

function writeRunVideos(set: RunVideos): void {
  const file = runVideosFile();
  writeFileSync(`${file}.tmp`, JSON.stringify(set satisfies RunVideos));
  renameSync(`${file}.tmp`, file);
}

async function withFileLock<T>(fn: () => Promise<T>): Promise<T> {
  const lock = `${runVideosFile()}.lock`;
  const deadline = Date.now() + 2 * LOCK_STALE_MS;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch {
      const age = (() => {
        try {
          return Date.now() - statSync(lock).mtimeMs;
        } catch {
          return 0;
        }
      })();
      if (age > LOCK_STALE_MS || Date.now() > deadline) {
        try {
          rmdirSync(lock);
        } catch {
          /* another worker took it over */
        }
        continue;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  try {
    return await fn();
  } finally {
    try {
      rmdirSync(lock);
    } catch {
      /* already gone */
    }
  }
}

/** The run videos' owner with a fresh access token, or null (no shared videos, or no owner session recorded). */
export async function runOwner(): Promise<{ accessToken: string } | null> {
  if (!sharedRunVideosOn() || !runVideos()?.owner) return null;
  return withFileLock(async () => {
    const set = runVideos()!;
    const owner = set.owner!;
    if (Date.now() - owner.at > OWNER_REFRESH_AFTER_MS && owner.refreshToken) {
      const user = { accessToken: owner.accessToken };
      const refreshToken = await refreshUser(user, owner.refreshToken);
      if (user.accessToken !== owner.accessToken) {
        set.owner = { accessToken: user.accessToken, refreshToken, at: Date.now() };
        writeRunVideos(set);
      }
    }
    return { accessToken: set.owner!.accessToken };
  });
}

const runVideosFile = () => process.env.E2E_RUN_VIDEOS_FILE || path.join(os.tmpdir(), `aun-run-videos-${process.env.E2E_RUN_ID || 'local'}.json`);

/** On for a deployed target when the workflow asks for it (never on the local stack: its uploads are free). */
export const sharedRunVideosOn = (): boolean => process.env.E2E_SHARED_RUN_VIDEOS === '1' && releaseEnv() !== 'local';

/** The run's shared videos, or null when this run has none (specs then upload their own). */
export function runVideos(): RunVideos | null {
  if (!sharedRunVideosOn()) return null;
  const file = runVideosFile();
  if (!existsSync(file)) throw new Error(`E2E_SHARED_RUN_VIDEOS=1 but ${file} is missing: the global setup did not create the run's videos`);
  return JSON.parse(readFileSync(file, 'utf8')) as RunVideos;
}

let allReady: Promise<void> | null = null;

/**
 * Waits until every shared clip is ready, in parallel and once per worker process (later calls
 * reuse the wait). Call it from a beforeAll with a long timeout (test.setTimeout): a slow Bunny
 * encode then skips with #929 (DataScope.waitReady), never times a test out.
 */
export async function runVideosReady(): Promise<RunVideos> {
  const set = runVideos();
  if (!set) throw new Error('runVideosReady: this run has no shared videos (E2E_SHARED_RUN_VIDEOS is not 1)');
  // Bunny could not take the clips (a provider slowdown, #929): nothing to wait for or play
  if (set.unavailable) {
    if (set.unavailableVendor) {
      skipVendorDegraded({ provider: 'bunny', what: "the run's shared clips", kind: 'upload-lost', waitedS: 0, videos: [], detail: set.unavailable.slice(0, 200) });
    }
    // Our proxy or edge failed the uploads: the gate blocks on this (encode-timeout), it is ours
    test.info().annotations.push({ type: 'encode-timeout', description: `the run's shared clips could not be uploaded: ${set.unavailable.slice(0, 200)}` });
    test.skip(true, `the run's shared videos could not be uploaded: ${set.unavailable}`);
  }
  allReady ??= Promise.all(RUN_VIDEO_CLIPS.map((clip) => new DataScope().waitReady(set.videos[clip].id, set.videos[clip].title, runOwner))).then(() => undefined);
  try {
    await allReady;
  } catch (error) {
    allReady = null;
    throw error;
  }
  return set;
}

/** A shared run video, ready (see runVideosReady). */
export async function runVideo(clip: RunVideoClip): Promise<CreatedVideo> {
  return (await runVideosReady()).videos[clip];
}

/** Records every video this page initiates on the upload page (the upload cap counts them). */
export function trackRunUploads(page: Page): void {
  page.on('response', async (res) => {
    if (res.request().method() !== 'POST' || !/\/api\/videos\/upload\/initiate$/.test(new URL(res.url()).pathname)) return;
    const body = (await res.json().catch(() => ({}))) as { result?: { videoId?: string } };
    if (body.result?.videoId) recordResource('video', body.result.videoId);
  });
}

/** Playwright global setup: uploads the run's shared clips once; the returned function deletes them. */
export default async function globalSetup(): Promise<void | (() => Promise<void>)> {
  if (!sharedRunVideosOn()) return;
  const scope = new DataScope();
  let owner: WebUser | undefined;
  const browser = await chromium.launch();
  try {
    const creator = await scope.createCreator(browser, 'run-videos');
    const channelId = creator.channelIds[0]!;
    const videos = {} as Record<RunVideoClip, CreatedVideo>;
    // Uploaded, not awaited: the encodes run while the first tests start; runVideo() waits
    for (const clip of RUN_VIDEO_CLIPS) videos[clip] = await scope.createVideo(creator.user, channelId, { clip, waitReady: false });
    writeRunVideos({ channelId, videos, owner: { accessToken: creator.user.accessToken, refreshToken: scope.refreshTokenOf(creator.user), at: Date.now() } });
    owner = creator.user;
  } catch (error) {
    await scope.cleanup();
    if (!(error instanceof ProviderUploadError)) throw error;
    // The upload failed twice: the run goes on, and the specs that need these clips skip; the
    // gate blocks on it unless Bunny was the cause (vendor-rules.ts)
    console.warn(`[run-videos] ${error.message}`);
    writeRunVideos({ channelId: '', videos: {} as Record<RunVideoClip, CreatedVideo>, unavailable: error.message, unavailableVendor: error.vendor });
    return;
  } finally {
    await browser.close();
  }
  return async () => {
    // The workers may have rotated the owner's refresh token: delete with the latest session
    const latest = (() => {
      try {
        return runVideos()?.owner;
      } catch {
        return undefined;
      }
    })();
    if (owner && latest) scope.adoptSession(owner, latest.accessToken, latest.refreshToken);
    await scope.cleanup();
  };
}
