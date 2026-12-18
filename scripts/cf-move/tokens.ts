import { ApiError, Cloudflare, segment } from './cloudflare.ts';
import type { Item } from './discovery.ts';

// Short-lived, account-owned tokens minted for one run. Values are masked before first use, never logged and
// never written to disk. Every minted token is checked with the verify call and its policies are read back.

export type TokenInfo = { id: string; kind: 'account' | 'user'; status: string; expiresOn?: string };
export type Minted = { id: string; value: string };

/** Verifies the client's own token: account-owned first, then user token. */
export async function verifyToken(cf: Cloudflare): Promise<TokenInfo> {
  const read = async (path: string, kind: TokenInfo['kind']) => {
    const row = await cf.get<{id?: string; status?: string; expires_on?: string}>(path);
    if (typeof row?.id !== 'string' || !row.id) throw new Error('Token verify returned no id');
    return {id: row.id, kind, status: String(row.status ?? ''), expiresOn: row.expires_on};
  };
  let info: TokenInfo;
  try {
    info = await read(cf.account + '/tokens/verify', 'account');
  } catch {
    info = await read('/user/tokens/verify', 'user');
  }
  if (info.status !== 'active') throw new Error('Cloudflare token is not active');
  return info;
}

export type MintSpec = {
  /** Token name, for the dashboard. */
  name: string;
  /** Each pattern must match exactly one account-scoped permission group. */
  groups: {pattern: RegExp; label: string}[];
  lifetimeMs: number;
};

/**
 * Mints an account-owned token on the client's account holding exactly the named permission groups on that
 * account, then verifies it and reads its policies back. A token that fails its checks is revoked before the
 * error propagates. Never falls back to another token.
 */
export async function mintAccountToken(cf: Cloudflare, spec: MintSpec, onCreated: (id: string) => void,
  mask: (value: string) => void, now = Date.now()): Promise<Minted> {
  const all = await cf.list<Item>(cf.account + '/tokens/permission_groups');
  const ids = spec.groups.map(({pattern, label}) => {
    const matches = all.filter(group => pattern.test(String(group.name)) &&
      (!Array.isArray(group.scopes) || group.scopes.includes('com.cloudflare.api.account')));
    if (matches.length !== 1) throw new Error(`Expected one ${label} permission group in the account, found ${matches.length}`);
    return String(matches[0].id);
  });
  const resource = 'com.cloudflare.api.account.' + cf.id;
  const expiresOn = new Date(now + spec.lifetimeMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
  let created: {id?: string; value?: string};
  try {
    created = await cf.write<{id?: string; value?: string}>('POST', cf.account + '/tokens', {
      name: spec.name, expires_on: expiresOn,
      policies: [{effect: 'allow', resources: {[resource]: '*'}, permission_groups: ids.map(id => ({id}))}],
    });
  } catch (error) {
    throw new Error('Could not mint a run token. The token needs Account API Tokens Edit. ' +
      (error instanceof Error ? error.message : ''));
  }
  if (typeof created?.id !== 'string' || !created.id || typeof created.value !== 'string' || !created.value) {
    throw new Error('Cloudflare returned no token');
  }
  const token = {id: created.id, value: created.value};
  mask(token.value);
  onCreated(token.id);
  try {
    const verified = await cf.withToken(token.value, true).get<{id?: string; status?: string; expires_on?: string}>(
      cf.account + '/tokens/verify');
    if (verified?.id !== token.id || verified.status !== 'active') throw new Error('Minted token did not verify as active');
    const details = await cf.get<{policies?: Item[]; expires_on?: string}>(cf.account + '/tokens/' + segment(token.id));
    const policies = details?.policies ?? [];
    const policy = policies[0] ?? {};
    const resources = policy.resources as Record<string, unknown> | undefined;
    const groups = ((policy.permission_groups as Item[] | undefined) ?? []).map(group => String(group.id)).sort();
    const expires = Date.parse(String(details?.expires_on ?? verified.expires_on ?? ''));
    const scoped = policies.length === 1 && policy.effect === 'allow' &&
      resources && Object.keys(resources).length === 1 && resources[resource] === '*' &&
      JSON.stringify(groups) === JSON.stringify([...ids].sort()) &&
      Number.isFinite(expires) && expires <= now + spec.lifetimeMs + 60_000;
    if (!scoped) {
      throw new Error(`Minted token scope check failed: it must hold only ${spec.groups.map(g => g.label).join(', ')} on the account`);
    }
  } catch (error) {
    await revokeToken(cf, token.id).catch(() => {});
    throw error;
  }
  return token;
}

export async function revokeToken(cf: Cloudflare, id: string) {
  try {
    await cf.write('DELETE', cf.account + '/tokens/' + segment(id));
  } catch (error) {
    // Already gone counts as revoked.
    if (!(error instanceof ApiError && error.status === 404)) throw error;
  }
}

export const hours = (count: number) => count * 60 * 60 * 1000;
export const r2Read = {pattern: /^Workers R2 Storage Read$/, label: 'Workers R2 Storage Read'};
export const r2Write = {pattern: /^Workers R2 Storage Write$/, label: 'Workers R2 Storage Write'};

/**
 * Names of the permission groups the client's own token holds (names only: no ids, resources or values), for
 * diagnosing a 401/403. Account tokens read themselves under /accounts/{id}/tokens/{id}; user tokens under /user/tokens.
 */
export async function tokenGroupNames(cf: Cloudflare): Promise<string[]> {
  const info = await verifyToken(cf);
  const path = info.kind === 'account' ? cf.account + '/tokens/' + segment(info.id) : '/user/tokens/' + segment(info.id);
  const details = await cf.get<{policies?: {permission_groups?: {id?: string; name?: string}[]}[]}>(path);
  const held = (details?.policies ?? []).flatMap(policy => policy.permission_groups ?? []);
  let names = new Map<string, string>();
  if (held.some(group => !group.name)) {
    const all = await cf.list<{id?: string; name?: string}>(cf.account + '/tokens/permission_groups').catch(() => []);
    names = new Map(all.map(group => [String(group.id), String(group.name)]));
  }
  return [...new Set(held.map(group => group.name ?? names.get(String(group.id)) ?? 'unknown group'))].sort();
}
