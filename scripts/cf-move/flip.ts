import { spawnSync } from 'node:child_process';
import { Cloudflare } from './cloudflare.ts';
import { readJson, writeJson } from './files.ts';
import { sourcePath, type SourceRecord } from './state.ts';
import { mintAccountToken, revokeToken } from './tokens.ts';

// At the CI credential flip CLOUDFLARE_API_TOKEN stops being a source token. retire (30 days later) still needs one.
// If the source token can mint (Account API Tokens Edit), mint a long-lived account token with only what retire
// deletes and store it as the AlUmmahNow repo secret CF_MOVE_SOURCE_API_TOKEN. If it cannot, retire becomes the one
// step that asks for CF_MOVE_SOURCE_API_TOKEN.

export const retireGroups = [
  {pattern: /^Workers Scripts (Write|Edit)$/, label: 'Workers Scripts Write'},
  {pattern: /^D1 (Write|Edit)$/, label: 'D1 Write'},
  {pattern: /^Workers KV Storage (Write|Edit)$/, label: 'Workers KV Storage Write'},
  {pattern: /^Queues (Write|Edit)$/, label: 'Queues Write'},
  {pattern: /^Workers R2 Storage (Write|Edit)$/, label: 'Workers R2 Storage Write'},
];
const retireLifetimeMs = 120 * 24 * 60 * 60 * 1000;

export async function mintRetireToken(directory: string, source: Cloudflare, ghToken: string, run: string,
  mask: (value: string) => void, log: (line: string) => void,
  setSecret = (value: string) => {
    const result = spawnSync('gh', ['secret', 'set', 'CF_MOVE_SOURCE_API_TOKEN', '--repo', 'Al-Ummah-Now/AlUmmahNow'], {
      input: value, env: {...process.env, GH_TOKEN: ghToken, GH_PROMPT_DISABLED: '1'}, stdio: ['pipe', 'ignore', 'ignore'],
    });
    if (result.status !== 0) throw new Error('Could not store CF_MOVE_SOURCE_API_TOKEN');
  }) {
  const record = readJson<SourceRecord>(sourcePath(directory));
  if (record.account !== source.id) throw new Error('Source client does not match the recorded source account');
  if (record.flip) return;
  let mintedTokenId: string | undefined;
  try {
    const token = await mintAccountToken(source, {name: 'cf-move-retire-' + run, groups: retireGroups, lifetimeMs: retireLifetimeMs},
      id => void (mintedTokenId = id), mask);
    setSecret(token.value);
    log(`Minted source token ${token.id} for retire and stored it as CF_MOVE_SOURCE_API_TOKEN.`);
  } catch (error) {
    if (mintedTokenId) await revokeToken(source, mintedTokenId).catch(() => {});
    mintedTokenId = undefined;
    log('Could not mint a long-lived source token (' + (error instanceof Error ? error.message : 'unknown') +
      '). retire will need CF_MOVE_SOURCE_API_TOKEN.');
  }
  writeJson(sourcePath(directory), {...record, flip: {at: new Date().toISOString(), mintedTokenId}} satisfies SourceRecord);
}
