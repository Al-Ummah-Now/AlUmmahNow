import { Cloudflare } from './cloudflare.ts';
import { readJson, writeJson } from './files.ts';
import { sourcePath, type SourceRecord } from './state.ts';
import { hours, mintAccountToken, revokeToken } from './tokens.ts';

// At the CI credential switch CLOUDFLARE_API_TOKEN stops being a source token. Nothing long-lived is minted or stored
// then; the switch only records its time. retire (30 days later) resolves a source token (CF_MOVE_SOURCE_API_TOKEN, an
// environment secret on cloudflare-account-move, or the CI token if it still points at the source) and, when that
// token can mint, works through a short-lived token holding only what retire deletes, revoked when the step ends.

export const retireGroups = [
  {pattern: /^Workers Scripts (Write|Edit)$/, label: 'Workers Scripts Write'},
  {pattern: /^D1 (Write|Edit)$/, label: 'D1 Write'},
  {pattern: /^Workers KV Storage (Write|Edit)$/, label: 'Workers KV Storage Write'},
  {pattern: /^Queues (Write|Edit)$/, label: 'Queues Write'},
  {pattern: /^Workers R2 Storage (Write|Edit)$/, label: 'Workers R2 Storage Write'},
];

export function recordFlip(directory: string, now = new Date()) {
  const record = readJson<SourceRecord>(sourcePath(directory));
  if (!record.flip) writeJson(sourcePath(directory), {...record, flip: {at: now.toISOString()}} satisfies SourceRecord);
}

export async function retireClient(source: Cloudflare, run: string, mask: (value: string) => void, log: (line: string) => void) {
  let minted: string | undefined;
  try {
    const token = await mintAccountToken(source, {name: 'cf-move-retire-' + run, groups: retireGroups, lifetimeMs: hours(6)},
      id => void (minted = id), mask);
    log(`Retire runs with short-lived source token ${token.id} (revoked at step end).`);
    return {client: source.withToken(token.value, false), close: () => revokeToken(source, token.id)};
  } catch (error) {
    if (minted) await revokeToken(source, minted).catch(() => {});
    log('The source token cannot mint a short-lived token (' + (error instanceof Error ? error.message : 'unknown') + '); retire uses it directly.');
    return {client: source, close: async () => {}};
  }
}
