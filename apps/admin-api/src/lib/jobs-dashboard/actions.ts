/**
 * Retry and Cancel on the jobs dashboard (docs/admin/JOBS-DASHBOARD.md, Actions): who may do what, and the
 * commands that do it. A request only records a command and its audit line and puts it on the jobs queue; the
 * queue runs it, once, through the retry or cancel the job's own page uses.
 */
import {
  ADMIN_JOB_UNCANCELLABLE_KINDS, featureGate, isJobPipeline, isSuperAdminOnlyJob, JOB_ACTIONS_SETTINGS_KEY, JOB_HEAD_EVENT, jobHasCancel, jobMayCancel, jobMayRetry, jobRef, jobRetryCall, jobSource, publishAdminLive,
  hasContentPermission, restrictedAdminLiveEvent, type AdminContentPermission, type AdminLiveEnv, type JobActionBlock, type JobActionName, type JobActionState, type JobCommand, type JobCommandState, type JobHead, type JobPipeline,
} from '@al-ummah/shared-types';
import type { AdminBindings } from '../../base/types';
import type { D1Database, D1PreparedStatement } from '../types';
import { callVideos, VideosError } from '../content/videosClient';
import { mayRetry, runRetry } from '../errors-actions';
import { logger } from '../logger';
import { callVideosInternal, ProcessingApiError } from '../processing/videosProcessing';
import { auditOriginJson } from '../request-origin';
import { hasPermission } from '../roles';
import { nativeId } from './links';
import { drainOutbox } from './project';
import { applyJobOps, readHeads } from './store';

/** Runs a command gets before it is given up and flagged */
export const COMMAND_RUNS = 5;
/** A command nobody picked up for this long is sent again by the five-minute tick (longer than any wait between runs) */
const COMMAND_STALE_MS = 20 * 60_000;
/** Commands one admin may ask for in a minute, "Retry all failed" aside */
export const COMMANDS_PER_MINUTE = 30;

// ── What is on ─────────────────────────────────────────────────────────────

export interface ActionSettings {
  on: boolean;
  pipelines: ReadonlySet<JobPipeline>;
}
export async function readActionPipelines(db: D1Database): Promise<JobPipeline[]> {
  const row = await db.prepare('SELECT value FROM site_settings WHERE key = ?').bind(JOB_ACTIONS_SETTINGS_KEY).first<{ value: string }>();
  try {
    const value = row ? (JSON.parse(row.value) as { pipelines?: unknown }) : null;
    return Array.isArray(value?.pipelines) ? value.pipelines.filter(isJobPipeline) : [];
  } catch {
    return [];
  }
}
/** Off when the switches cannot be read: an action waits for a clear answer */
export async function readActionSettings(env: AdminBindings): Promise<ActionSettings> {
  const [gate, pipelines] = await Promise.all([featureGate(env as never, 'jobsDashboardActions').catch(() => ({ on: false })), readActionPipelines(env.REPORTS_DB)]);
  return { on: gate.on, pipelines: new Set(pipelines) };
}
export async function writeActionPipelines(db: D1Database, pipelines: readonly JobPipeline[], actorId: string, now = new Date().toISOString()): Promise<void> {
  const before = await readActionPipelines(db);
  await db.batch([
    db
      .prepare('INSERT INTO site_settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at')
      .bind(JOB_ACTIONS_SETTINGS_KEY, JSON.stringify({ pipelines }), actorId, now),
    db
      .prepare('INSERT INTO site_settings_log (id, key, old_value, new_value, actor_id, created_at, origin) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(crypto.randomUUID(), JOB_ACTIONS_SETTINGS_KEY, JSON.stringify({ pipelines: before }), JSON.stringify({ pipelines }), actorId, now, auditOriginJson()),
  ]);
}

// ── Who may do what ────────────────────────────────────────────────────────

/** What the job's own page asks for, where that is more than the Errors page's `errors:manage` and the retry's own rules */
const SOURCE_PERMISSIONS: Readonly<Record<string, AdminContentPermission>> = { caption: 'creators:manage', short_run: 'creators:manage', short_extract: 'creators:manage' };
/** Admin jobs that are only ever handled on their own page: child safety work, and a "Retry all failed" run */
const OWN_PAGE_ONLY = (kind: string): boolean => isSuperAdminOnlyJob(kind) || kind === 'jobs.retry-failed';

export type ActionHead = Pick<JobHead, 'src' | 'state' | 'kind' | 'ref' | 'pipeline' | 'scope'>;

function permitted(head: ActionHead, roles: readonly string[]): boolean {
  const extra = SOURCE_PERMISSIONS[head.src];
  // Cancel needs what starting it again needs: whoever may run the work may stop it
  return hasPermission(roles, 'errors:manage') && mayRetry(roles, jobRetryCall(head)) && (!extra || hasContentPermission(roles, extra));
}

/** Why this action is not offered, or null when it is. `pending` is another command still at work on the job. */
export function actionBlock(head: ActionHead, action: JobActionName, roles: readonly string[], settings: ActionSettings, pending = false): JobActionBlock | null {
  const has = action === 'retry' ? jobRetryCall(head) !== null : jobHasCancel(head.src);
  if (!has || head.scope === 'super' || (head.src === 'admin' && OWN_PAGE_ONLY(head.kind))) return 'unsupported';
  if (action === 'cancel' && head.src === 'admin' && (ADMIN_JOB_UNCANCELLABLE_KINDS as readonly string[]).includes(head.kind)) return 'erasure';
  if (!(action === 'retry' ? jobMayRetry(head) : jobMayCancel(head))) return 'state';
  if (!settings.on) return 'actions_off';
  if (!settings.pipelines.has(head.pipeline)) return 'pipeline_off';
  if (!permitted(head, roles)) return 'permission';
  return pending ? 'pending' : null;
}
export function actionStates(head: ActionHead, roles: readonly string[], settings: ActionSettings, pending: boolean): Record<JobActionName, JobActionState> {
  const state = (action: JobActionName): JobActionState => {
    const why = actionBlock(head, action, roles, settings, pending);
    return { allowed: why === null, why };
  };
  return { retry: state('retry'), cancel: state('cancel') };
}

// ── Commands ───────────────────────────────────────────────────────────────

export interface CommandRow {
  id: string;
  actor_id: string;
  idem_key: string;
  job_id: string;
  action: JobActionName;
  generation: number;
  roles: string;
  bulk_id: string | null;
  state: JobCommandState;
  attempts: number;
  reason: string | null;
  created_ms: number;
  updated_ms: number;
}
export const commandView = (row: CommandRow): JobCommand => ({ id: row.id, jobId: row.job_id, action: row.action, state: row.state, reason: row.reason, createdAt: row.created_ms });
export const isPending = (row: Pick<CommandRow, 'state'> | null): boolean => row?.state === 'queued' || row?.state === 'running';
export const latestCommand = (db: D1Database, jobId: string): Promise<CommandRow | null> => db.prepare('SELECT * FROM job_command WHERE job_id = ? ORDER BY created_ms DESC, id DESC LIMIT 1').bind(jobId).first<CommandRow>();
export const commandByKey = (db: D1Database, actorId: string, key: string): Promise<CommandRow | null> => db.prepare('SELECT * FROM job_command WHERE actor_id = ? AND idem_key = ?').bind(actorId, key).first<CommandRow>();

export async function tooManyCommands(db: D1Database, actorId: string, now = Date.now()): Promise<boolean> {
  const row = await db.prepare('SELECT COUNT(*) AS n FROM job_command WHERE created_ms > ? AND actor_id = ? AND bulk_id IS NULL').bind(now - 60_000, actorId).first<{ n: number }>();
  return (row?.n ?? 0) >= COMMANDS_PER_MINUTE;
}

export interface NewCommand {
  id: string;
  actorId: string;
  key: string;
  jobId: string;
  action: JobActionName;
  generation: number;
  roles: readonly string[];
  bulkId?: string;
}
export const commandInsert = (db: D1Database, c: NewCommand, now: number): D1PreparedStatement =>
  db
    .prepare("INSERT OR IGNORE INTO job_command (id, actor_id, idem_key, job_id, action, generation, roles, bulk_id, state, created_ms, updated_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)")
    .bind(c.id, c.actorId, c.key, c.jobId, c.action, c.generation, JSON.stringify(c.roles), c.bulkId ?? null, now, now);

/** Puts commands on the queue. One that cannot be sent stays recorded, and the five-minute tick sends it. */
export async function sendCommands(env: AdminBindings, ids: readonly string[]): Promise<void> {
  if (!ids.length) return;
  try {
    await env.JOBS_QUEUE!.sendBatch(ids.map((id) => ({ body: { v: 1 as const, type: 'command' as const, id }, contentType: 'json' as const })));
  } catch (error) {
    logger.warn('[Jobs] Actions not queued yet; the next tick sends them', { count: ids.length, error });
  }
}
/** Actions whose message was lost */
export async function staleCommands(db: D1Database, now = Date.now()): Promise<{ commands: string[]; bulks: string[] }> {
  const [commands, bulks] = await db.batch<{ id: string }>([
    db.prepare("SELECT id FROM job_command WHERE state IN ('queued', 'running') AND updated_ms < ? ORDER BY updated_ms LIMIT 50").bind(now - COMMAND_STALE_MS),
    db.prepare("SELECT id FROM job_bulk WHERE state IN ('queued', 'running') AND updated_ms < ? LIMIT 10").bind(now - COMMAND_STALE_MS),
  ]);
  return { commands: (commands?.results ?? []).map((r) => r.id), bulks: (bulks?.results ?? []).map((r) => r.id) };
}

/** A failure that may pass: the command runs again */
class Transient extends Error {}
/** The source said no: running it again would hear the same */
class Refused extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

async function callRetry(env: AdminBindings, head: JobHead, command: CommandRow, roles: string[]): Promise<void> {
  const out = await runRetry(env, jobRetryCall(head), `job-command:${command.id}`, { actor: { id: command.actor_id, email: null }, roles, childSafety: false });
  if (out.ok) return;
  // runRetry answers in text: a 5xx, a 429 or no answer may pass, anything else is the source's decision
  if (/: 5\d\d\b|: 429\b|^Retry failed:|is not bound/.test(out.result)) throw new Transient(out.result);
  throw new Refused(out.status === 'dismissed' ? 'not_found' : 'refused');
}

const CANCELS: Readonly<Record<string, (env: AdminBindings, id: string, actorId: string) => Promise<unknown>>> = {
  admin: (env, id, actorId) => callVideos(env, `/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST', actorId }),
  caption: (env, id, actorId) => callVideos(env, `/captions/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST', actorId }),
  short_run: (env, id, actorId) => callVideos(env, `/shorts/runs/${encodeURIComponent(id)}/cancel`, { method: 'POST', actorId }),
  short_extract: (env, id, actorId) => callVideos(env, `/shorts/extracts/${encodeURIComponent(id)}/cancel`, { method: 'POST', actorId }),
  transcode: (env, id, actorId) => callVideosInternal(env as never, '/internal/media/troubleshoot/actions', { method: 'POST', json: { action: 'cancel', videoId: id, actorId } }),
};
export const CANCEL_SOURCES: readonly string[] = Object.keys(CANCELS);

async function callCancel(env: AdminBindings, head: JobHead, command: CommandRow): Promise<void> {
  try {
    await CANCELS[head.src]!(env, nativeId(head), command.actor_id);
  } catch (error) {
    const status = error instanceof VideosError || error instanceof ProcessingApiError ? error.status : 503;
    if (status >= 500 || status === 429) throw new Transient(error instanceof Error ? error.message : String(error));
    throw new Refused(status === 404 ? 'not_found' : 'refused');
  }
}

/** The job's newest state: what its source says now, when the source has an outbox */
async function freshHead(env: AdminBindings, jobId: string): Promise<JobHead | null> {
  const db = jobSource(jobId.slice(0, jobId.indexOf(':')))?.db;
  if (db) await drainOutbox(env, db);
  return (await readHeads(env.REPORTS_DB, [jobId])).get(jobId) ?? null;
}

async function finish(env: AdminBindings, command: CommandRow, state: Exclude<JobCommandState, 'queued' | 'running'>, reason: string | null, head: JobHead | null): Promise<void> {
  await env.REPORTS_DB.prepare('UPDATE job_command SET state = ?, reason = ?, updated_ms = ? WHERE id = ?').bind(state, reason, Date.now(), command.id).run();
  if (!head) return;
  const event = { kind: JOB_HEAD_EVENT, key: `${JOB_HEAD_EVENT}:${head.id}`, id: head.id, revision: head.revision };
  await publishAdminLive(env as AdminLiveEnv, head.scope === 'super' ? 'restricted' : 'jobs', head.scope === 'super' ? restrictedAdminLiveEvent('jobs', event) : event);
}

export type CommandOutcome = 'done' | 'rejected' | 'failed' | 'gone';

/**
 * Runs one command. Throws when it should run again. The same command delivered twice does its work once: what it
 * asks for is checked against the job as it is now, and a run that has moved on is left alone.
 */
export async function runCommand(env: AdminBindings, id: string): Promise<CommandOutcome> {
  const db = env.REPORTS_DB;
  const command = await db.prepare("UPDATE job_command SET state = 'running', attempts = attempts + 1, updated_ms = ? WHERE id = ? AND state IN ('queued', 'running') RETURNING *").bind(Date.now(), id).first<CommandRow>();
  if (!command) return 'gone';
  const roles = JSON.parse(command.roles) as string[];
  let head: JobHead | null = null;
  try {
    head = await freshHead(env, command.job_id);
    if (!head) throw new Refused('not_found');
    if (head.generation !== command.generation) {
      // A run after the one it was about: this command's own, from a delivery that died before it could say so, or somebody else's
      if (command.action === 'retry' && command.attempts > 1) {
        await finish(env, command, 'done', null, head);
        return 'done';
      }
      throw new Refused('changed');
    }
    const block = actionBlock(head, command.action, roles, await readActionSettings(env));
    if (block === 'state' && command.action === 'cancel' && head.state === 'cancelled') {
      await finish(env, command, 'done', null, head);
      return 'done';
    }
    if (block) throw new Refused(block === 'state' ? 'changed' : block);
    if (command.action === 'retry') await callRetry(env, head, command, roles);
    else await callCancel(env, head, command);
    if (head.src === 'dead_letter') {
      // The message is work of its own again: the dead letter is dealt with
      const now = Date.now();
      await applyJobOps(db, [{ op: 'event', event: { eid: `command:${id}`, at: now, seq: 0, job: { id: head.id, src: head.src, pipeline: head.pipeline, kind: head.kind, phase: head.phase, item: head.item_kind && head.item_id ? { kind: head.item_kind, id: head.item_id } : null, channelId: head.channel_id, state: 'skipped', reason: 'replayed', attempt: head.attempt, createdAt: head.created_ms, updatedAt: now, finishedAt: now, ref: jobRef(head) } } }]);
    }
    // What the source did with it, shown at once
    head = (await freshHead(env, command.job_id)) ?? head;
    await finish(env, command, 'done', null, head);
    return 'done';
  } catch (error) {
    if (error instanceof Refused) {
      logger.debug('[Jobs] Action refused', { id, action: command.action, job: command.job_id, reason: error.code });
      await finish(env, command, 'rejected', error.code, head);
      return 'rejected';
    }
    if (command.attempts < COMMAND_RUNS) throw error;
    logger.error('[Jobs] Action gave up', { id, action: command.action, job: command.job_id, attempts: command.attempts, error });
    await finish(env, command, 'failed', 'gave_up', head);
    return 'failed';
  }
}

/** Retry on the Errors page of an action that gave up: the same command, from the start */
export async function rerunCommand(env: AdminBindings, id: string): Promise<'queued' | 'gone' | 'unbound'> {
  if (!env.JOBS_QUEUE) return 'unbound';
  const row = await env.REPORTS_DB.prepare("UPDATE job_command SET state = 'queued', attempts = 0, reason = NULL, updated_ms = ? WHERE id = ? AND state = 'failed' RETURNING id").bind(Date.now(), id).first<{ id: string }>();
  if (!row) return 'gone';
  await env.JOBS_QUEUE.send({ v: 1, type: 'command', id }, { contentType: 'json' });
  return 'queued';
}
