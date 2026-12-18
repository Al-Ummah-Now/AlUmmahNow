import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { environments, repositories, selections, type Config } from './inventory.ts';
import type { IdMap } from './provision.ts';
import { writeJson, writeText } from './files.ts';

const author = 'meywd <3499969+meywd@users.noreply.github.com>';
const trailer = 'Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>';
const footer = '🤖 Generated with [Claude Code](https://claude.com/claude-code)';
const title = 'Point Cloudflare deployments at the dedicated account';

export function rewriteConfig(file: string, config: Config, maps: IdMap[], zoneIds: Record<string, string>) {
  const entries = selections(file, config);
  if (!entries.length) return undefined;
  const result = structuredClone(config);
  const allowed = new Set(entries.flatMap(entry => entry.key ? [entry.key] : []));
  if (result.env) {
    for (const key of Object.keys(result.env)) {
      if (!allowed.has(key)) delete result.env[key];
    }
  }
  for (const entry of entries) {
    const map = maps.find(candidate => candidate.env === entry.env)!;
    const region = entry.key ? result.env![entry.key] : result;
    delete region.account_id;
    function walk(value: object) {
      for (const [key, v] of Object.entries(value)) {
        const row = value as Record<string, unknown>;
        if (['preview_id', 'preview_database_id', 'preview_bucket_name'].includes(key)) {
          delete row[key];
        } else if (typeof v === 'string') {
          if (['id', 'database_id', 'store_id', 'zone_id'].includes(key)) {
            const newId = (key === 'zone_id' ? zoneIds : map.ids)[v];
            if (!newId) throw new Error(`Unmapped ${key} in ${file} (${entry.env})`);
            row[key] = newId;
          } else if (map.widgets[v]) {
            row[key] = map.widgets[v];
          }
        } else if (v && typeof v === 'object' && key !== 'env') {
          walk(v);
        }
      }
    }
    walk(region);
  }
  result.account_id = maps[0].targetAccount;
  return result;
}

export function replaceReleaseIds(text: string, ids: Record<string, string>) {
  return text.replace(/(?<![\w-])[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}(?![\w-])|(?<![\w-])[a-f0-9]{32}(?![\w-])/gi,
    id => ids[id] ?? id);
}

/** Paths never rewritten: the migration tooling and its maps must keep the source IDs. */
const untouched = (repo: string, file: string) => repo === 'AlUmmahNow' && file.startsWith('scripts/cf-move/');

export function rewriteText(text: string, ids: Record<string, string>, widgets: Record<string, string>) {
  let result = replaceReleaseIds(text, ids);
  for (const [from, to] of Object.entries(widgets)) result = result.replaceAll(from, to);
  return result;
}

/**
 * Builds the held config changes: every tracked text file in the four repos (Wrangler configs, release scripts,
 * application code with hard-coded zone IDs, docs) has each known source ID replaced by its target ID — the account,
 * zones, D1, KV, the store and Turnstile sitekeys. Text replacement keeps formatting and comments. Afterwards no
 * source ID may remain outside scripts/cf-move/.
 */
export function plannedChanges(root: string, maps: IdMap[], zoneIds: Record<string, string>, repos: readonly string[] = repositories) {
  if (environments.some(env => maps.filter(map => map.env === env).length !== 1) ||
      maps.some(map => map.version !== 1 || map.targetAccount !== maps[0].targetAccount ||
        map.sourceAccount !== maps[0].sourceAccount || map.targetAccount === map.sourceAccount)) {
    throw new Error('Config rewrite requires one map per environment for the same account pair');
  }
  const ids: Record<string, string> = {...zoneIds, [maps[0].sourceAccount]: maps[0].targetAccount};
  const widgets: Record<string, string> = {};
  for (const map of maps) {
    for (const [from, to] of Object.entries(map.ids)) {
      if (ids[from] && ids[from] !== to) throw new Error('Conflicting target map for source ID ' + from);
      ids[from] = to;
    }
    for (const [from, to] of Object.entries(map.widgets)) {
      if (widgets[from] && widgets[from] !== to) throw new Error('Conflicting target map for sitekey ' + from);
      widgets[from] = to;
    }
  }
  const lower = Object.fromEntries(Object.entries(ids).map(([from, to]) => [from.toLowerCase(), to]));
  const lookup = new Proxy(lower, {get: (rows, key) => typeof key === 'string' ? rows[key.toLowerCase()] : undefined});
  return repos.map(repo => {
    const cwd = join(root, repo);
    const tracked = execFileSync('git', ['ls-files', '-z'], {cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024}).split('\0').filter(Boolean);
    const files: {file: string; text: string}[] = [];
    const leftovers: string[] = [];
    for (const file of tracked) {
      if (untouched(repo, file)) continue;
      const path = join(cwd, file);
      let buffer: Buffer;
      try {
        if (statSync(path).size > 4 * 1024 * 1024) continue;
        buffer = readFileSync(path);
      } catch {
        continue;
      }
      if (buffer.includes(0)) continue;
      const prior = buffer.toString('utf8');
      const text = rewriteText(prior, lookup, widgets);
      if (text !== prior) files.push({file, text});
      const remaining = Object.keys(lower).filter(id => text.toLowerCase().includes(id));
      if (remaining.length) leftovers.push(file);
    }
    return {repo, files, leftovers};
  });
}

/**
 * Applies the rewrite to one checkout in place, with no branch, commit or PR: the first deploy into the target builds
 * from the released commit of a repository before its held config PR is merged. Fails when a source ID would remain.
 */
export function applyConfig(root: string, repo: string, maps: IdMap[], zoneIds: Record<string, string>) {
  if (!repositories.includes(repo)) throw new Error('Unknown repository ' + repo);
  const [{files, leftovers}] = plannedChanges(root, maps, zoneIds, [repo]);
  if (leftovers.length) throw new Error('Source IDs remain after the rewrite in: ' + leftovers.map(file => repo + '/' + file).join(', '));
  for (const {file, text} of files) writeText(join(root, repo, file), text);
  return files.map(file => file.file);
}

export function rewrite(root: string, maps: IdMap[], zoneIds: Record<string, string>, publish: boolean) {
  const filesByRepo = plannedChanges(root, maps, zoneIds);
  const leftovers = filesByRepo.flatMap(({repo, leftovers}) => leftovers.map(file => repo + '/' + file));
  if (leftovers.length) throw new Error('Source IDs remain after the rewrite in: ' + leftovers.join(', '));
  const branch = 'ops/dedicated-cloudflare-config';
  for (const {repo} of filesByRepo) {
    const cwd = join(root, repo);
    const git = (args: string[]) => execFileSync('git', args, {cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
    if (git(['status', '--porcelain'])) throw new Error('Config rewrite requires a clean checkout of ' + repo);
    if (git(['branch', '--show-current']) !== 'main' || git(['rev-parse', 'HEAD']) !== git(['rev-parse', 'origin/main'])) {
      throw new Error('Start config rewrite on origin/main in ' + repo);
    }
    if (git(['branch', '--list', branch])) throw new Error('Config rewrite branch already exists in ' + repo);
  }
  const pulls = [];
  for (const {repo, files} of filesByRepo) {
    const cwd = join(root, repo);
    const git = (args: string[]) => execFileSync('git', args, {cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
    git(['switch', '-c', branch]);
    for (const {file, text} of files) {
      const path = join(cwd, file);
      if (!existsSync(path)) throw new Error('Config disappeared from ' + repo + '/' + file);
      writeText(path, text);
    }
    if (repo === repositories[0]) {
      for (const map of maps) writeJson(join(cwd, 'scripts/cf-move/id-maps', map.env + '.json'), map);
      writeJson(join(cwd, 'scripts/cf-move/id-maps/zones.json'), zoneIds);
      git(['add', 'scripts/cf-move/id-maps']);
    }
    if (files.length) git(['add', '--', ...files.map(file => file.file)]);
    git(['-c', 'user.name=meywd', '-c', 'user.email=3499969+meywd@users.noreply.github.com',
      'commit', '--author', author, '-m', title, '-m', trailer]);
    if (publish) {
      git(['push', 'origin', 'HEAD:refs/heads/' + branch]);
      pulls.push(execFileSync('gh', ['pr', 'create', '--repo', 'Al-Ummah-Now/' + repo, '--base', 'main',
        '--head', branch, '--draft', '--title', title, '--body',
        'Held for the owner-approved Cloudflare migration. Do not merge: it merges during the cutover, after the target zones are active.\n\n' +
        'Every source account, zone, D1, KV, Secrets Store and Turnstile ID in tracked files is replaced by its target ID from scripts/cf-move/id-maps.\n\n' + footer],
      {cwd, encoding: 'utf8'}).trim());
    }
  }
  return pulls;
}
