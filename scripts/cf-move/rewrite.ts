import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { configFiles, environments, repositories, selections, type Config } from './inventory.ts';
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

// These deploy and validation entry points mirror IDs from Wrangler configs.
const releaseIdFiles: Record<string, string[]> = {
  AlUmmahNow: [
    '.github/workflows/release.yml', '.github/workflows/release-e2e.yml', '.github/workflows/seed-qa.yml',
    'scripts/release/ensure-resources.ts', 'scripts/release/secrets-manifest.ts',
  ],
  AlUmmahNowAuth: ['scripts/release/secrets-manifest.ts'],
  AlUmmahNowCMS: ['scripts/release/envs.ts'],
  AlUmmahNowUI: ['apps/www/scripts/environments.ts', 'apps/sites/scripts/environments.ts'],
};

export function replaceReleaseIds(text: string, ids: Record<string, string>) {
  return text.replace(/(?<![\w-])[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}(?![\w-])|(?<![\w-])[a-f0-9]{32}(?![\w-])/gi,
    id => ids[id] ?? id);
}

export function rewrite(root: string, maps: IdMap[], zoneIds: Record<string, string>, publish: boolean) {
  if (environments.some(env => maps.filter(map => map.env === env).length !== 1) ||
      maps.some(map => map.version !== 1 || map.targetAccount !== maps[0].targetAccount ||
        map.sourceAccount !== maps[0].sourceAccount || map.targetAccount === map.sourceAccount)) {
    throw new Error('Config rewrite requires one map per environment for the same account pair');
  }
  const ids = {...zoneIds, [maps[0].sourceAccount]: maps[0].targetAccount};
  for (const map of maps) {
    for (const [from, to] of Object.entries(map.ids)) {
      if (ids[from] && ids[from] !== to) throw new Error('Conflicting target map for source ID ' + from);
      ids[from] = to;
    }
  }
  const filesByRepo = repositories.map(repo => {
    const files = configFiles(root, repo).flatMap(({file, config}) => {
      const rewritten = rewriteConfig(file, config, maps, zoneIds);
      return rewritten ? [{file, text: JSON.stringify(rewritten, null, 2) + '\n'}] : [];
    });
    for (const file of releaseIdFiles[repo]) {
      const prior = readFileSync(join(root, repo, file), 'utf8');
      const text = replaceReleaseIds(prior, ids);
      if (text !== prior) files.push({file, text});
    }
    return {repo, files};
  });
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
    git(['add', '--', ...files.map(file => file.file)]);
    git(['-c', 'user.name=meywd', '-c', 'user.email=3499969+meywd@users.noreply.github.com',
      'commit', '--author', author, '-m', title, '-m', trailer]);
    if (publish) {
      git(['push', 'origin', 'HEAD:refs/heads/' + branch]);
      pulls.push(execFileSync('gh', ['pr', 'create', '--repo', 'Al-Ummah-Now/' + repo, '--base', 'main',
        '--head', branch, '--draft', '--title', title, '--body',
        'Held for the owner-approved Cloudflare migration. Merge during the cutover after the target zones are active.\n\n' + footer],
      {cwd, encoding: 'utf8'}).trim());
    }
  }
  return pulls;
}
