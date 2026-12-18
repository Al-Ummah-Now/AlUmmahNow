import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';

const [before, head] = process.argv.slice(2);
const toolingFiles = new Set(['.github/workflows/cf-move.yml', '.github/workflows/cf-move-tests.yml', '.github/workflows/cf-move-deploy.yml',
  '.github/workflows/cf-move-side.yml']);
const toolingSpecial = new Set(['package.json', '.gitignore', '.github/workflows/deploy.yml', 'scripts/ci/select/graph.ts']);
const git = (...args) => execFileSync('git', args, {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']});

function isToolingOnly() {
  if (![before, head].every(ref => /^[a-f0-9]{40}$/.test(ref ?? ''))) return false;
  const changes = git('diff', '--name-only', '--no-renames', '-z', before, head).split('\0').filter(Boolean);
  const toolingPath = path => toolingFiles.has(path) || path.startsWith('scripts/cf-move/');
  if (!changes.some(toolingPath) || changes.some(path => !toolingPath(path) && !toolingSpecial.has(path))) return false;
  if (changes.includes('package.json')) {
    const old = JSON.parse(git('show', before + ':package.json'));
    const next = JSON.parse(git('show', head + ':package.json'));
    for (const manifest of [old, next]) {
      delete manifest.scripts['cf-move'];
      delete manifest.scripts['test:cf-move'];
    }
    if (!isDeepStrictEqual(old, next)) return false;
  }
  if (changes.includes('.github/workflows/deploy.yml')) {
    const version = git('show', before + ':.github/workflows/deploy.yml');
    if (version.includes('scripts/cf-move/tooling-only.mjs')) return false;
    // Drop out if this push changes an existing line outside the two additions
    // that wire the QA guard into deploy.yml.
    const diff = git('diff', '--unified=0', before, head, '--', '.github/workflows/deploy.yml');
    const removed = diff.split('\n').filter(line => /^-(?!--)/.test(line));
    if (removed.length !== 1 || removed[0].trimEnd() !== '-        run: bash scripts/release/check-qa-head.sh') return false;
  }
  if (changes.includes('scripts/ci/select/graph.ts')) {
    const old = git('show', before + ':scripts/ci/select/graph.ts');
    const next = git('show', head + ':scripts/ci/select/graph.ts');
    if (next.replace("      'scripts/cf-move/**',\n", '') !== old) return false;
  }
  return true;
}

try {
  process.exitCode = isToolingOnly() ? 0 : 1;
} catch {
  process.exitCode = 1;
}
