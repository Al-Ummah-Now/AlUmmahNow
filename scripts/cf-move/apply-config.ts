import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import type { ZoneMap } from './dns.ts';
import { readJson } from './files.ts';
import { environments, zones } from './inventory.ts';
import type { IdMap } from './provision.ts';
import { applyConfig } from './rewrite.ts';

// Rewrites one checkout in place from the committed ID maps (IDs, not secrets), for the first deploy into the target:
//   node --experimental-strip-types scripts/cf-move/apply-config.ts --repos-dir .. --repo AlUmmahNowAuth
// Local files only. No credentials, no network.

const {values} = parseArgs({options: {'repos-dir': {type: 'string'}, repo: {type: 'string'}}});
if (!values.repo) throw new Error('Usage: apply-config.ts --repo <repository> [--repos-dir <dir>]');
const mapsDir = fileURLToPath(new URL('./id-maps/', import.meta.url));
const maps = environments.map(env => readJson<IdMap>(join(mapsDir, env + '.json')));
const zoneMap = readJson<ZoneMap>(join(mapsDir, 'zone-map.json'));
const zoneIds = Object.fromEntries(Object.entries(zoneMap).map(([old, row]) => [old, row.id]));
if (Object.keys(zoneIds).length !== zones.length) throw new Error('The zone map must cover all six zones');
const files = applyConfig(resolve(values['repos-dir'] ?? '..'), values.repo, maps, zoneIds);
process.stdout.write(`${values.repo}: ${files.length} file(s) now point at the dedicated account:\n` + files.map(file => '  ' + file + '\n').join(''));
