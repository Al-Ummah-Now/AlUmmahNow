'use server';

/**
 * Agent access in the videos admin (wiki AUN-AGENTS §8.3): a user's override, the block list
 * (the agent kill switch), requests per app and URL pulls. admin-api /api/content; reading is open
 * to every admin, changes need creators:manage and are audited there.
 */
import type { AgentCallerAccess, AgentDenyEntry, CreatorAgentOverride } from '@al-ummah/shared-types';
import type { ActionResult } from './errors';
import { fetchAdmin, toResult } from './request';

export type AgentOverrideValue = 'allow' | 'deny' | null;
export type AgentBlockKind = 'client' | 'domain';
export interface AgentBlock extends Partial<AgentDenyEntry> {
  kind: AgentBlockKind;
  target: string;
}
export interface AgentClientUsage {
  clientId: string;
  requests: number;
  users: number;
  /** The last day with requests (days since 1970-01-01, UTC) */
  lastDay: number;
}
export type PullStatus = 'queued' | 'pulling' | 'done' | 'failed';
export interface PullJobRow {
  videoId: string;
  userId: string;
  channelId: string;
  clientId: string | null;
  sourceHost: string;
  bytes: number;
  stored: number;
  status: PullStatus;
  attempts: number;
  errorCode: string | null;
  errorDetail: string | null;
  createdAt: string;
  updatedAt: string;
}

const user = (userId: string) => `/api/content/users/${encodeURIComponent(userId)}/agent-access`;

/** The user's override (null: follows the tier) and what that gives them now. */
export async function getUserAgentAccess(userId: string): Promise<{ override: CreatorAgentOverride | null; access: AgentCallerAccess }> {
  return fetchAdmin(user(userId));
}

/** Allow, deny or follow the tier (null); `undo` marks the audit row of an Undo. */
export async function setUserAgentAccess(userId: string, override: AgentOverrideValue, reason: string | null, undo = false): Promise<ActionResult<unknown>> {
  return toResult(() => fetchAdmin(user(userId), { method: 'PUT', body: JSON.stringify({ override, reason, ...(undo ? { undo: true } : {}) }) }));
}

export async function listAgentBlocks(): Promise<{ blocks: AgentBlock[] }> {
  return fetchAdmin('/api/content/agents/blocks');
}

/** Blocks or unblocks an app (its client id) or every app on a domain. Takes effect within a minute. */
export async function setAgentBlock(input: { kind: AgentBlockKind; value: string; blocked: boolean; reason?: string | null; undo?: boolean }): Promise<ActionResult<unknown>> {
  return toResult(() => fetchAdmin('/api/content/agents/blocks', { method: 'PUT', body: JSON.stringify(input) }));
}

export async function getAgentUsage(days = 7): Promise<{ days: number; clients: AgentClientUsage[] }> {
  return fetchAdmin(`/api/content/agents/usage?days=${encodeURIComponent(String(days))}`);
}

export async function listAgentPulls(filter: { status?: PullStatus; video?: string } = {}): Promise<{ items: PullJobRow[] }> {
  const query = new URLSearchParams();
  if (filter.status) query.set('status', filter.status);
  if (filter.video) query.set('video', filter.video);
  const qs = query.toString();
  return fetchAdmin(`/api/content/agents/pulls${qs ? `?${qs}` : ''}`);
}
