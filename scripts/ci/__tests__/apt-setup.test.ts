import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** .github/actions/apt-install/apt-setup.sh with a folder in place of /etc/apt and a stand-in for apt-get. */
const SCRIPT = join(import.meta.dirname, '../../../.github/actions/apt-install/apt-setup.sh');
const RUNNER_LISTS = ['ubuntu.sources', 'microsoft-prod.list', 'azure-cli.sources', 'google-chrome.list'];

/** `down`: a pattern of the sources that do not answer. apt-get reads every list it finds, as the real one does. */
function setup(down: string) {
  const dir = mkdtempSync(join(tmpdir(), 'apt-setup-'));
  try {
    const bin = join(dir, 'bin');
    const lists = join(dir, 'apt/sources.list.d');
    for (const d of [bin, lists, join(dir, 'apt/apt.conf.d')]) mkdirSync(d, { recursive: true });
    for (const list of RUNNER_LISTS) {
      writeFileSync(join(lists, list), list === 'ubuntu.sources' ? 'URIs: http://archive.ubuntu.com/ubuntu/\n' : `deb https://${list.split('.')[0]}.example.test/apt stable main\n`);
    }
    const command = (name: string, body: string) => { writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`); chmodSync(join(bin, name), 0o755); };
    command('sudo', 'exec "$@"');
    command('timeout', 'shift 2; exec "$@"'); // --kill-after=15s 180
    command('dpkg', 'exit 0');
    command('apt-get', `shopt -s nullglob
for url in $(cat "$APT_DIR"/sources.list.d/*.list "$APT_DIR"/sources.list.d/*.sources | grep -oE 'https?://[^ ]+'); do
  if [[ "$url" =~ $DOWN ]]; then echo "W: Failed to fetch \${url%/}/dists/noble/InRelease  429  Too Many Requests"; bad=1; fi
done
[ -z "\${bad:-}" ] || echo "W: Some index files failed to download. They have been ignored, or old ones used instead."`);
    // macOS's sed takes the word after -i as a suffix; the runners' does not
    if (process.platform === 'darwin') command('sed', 'if [ "$1" = -i ]; then shift; exec /usr/bin/sed -i "" "$@"; fi; exec /usr/bin/sed "$@"');
    const run = spawnSync('bash', [SCRIPT], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, APT_DIR: join(dir, 'apt'), DOWN: down } });
    return { code: run.status, out: run.stdout + run.stderr, lists: readdirSync(lists).sort() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a source the runner image adds and CI does not use cannot stop an install', () => {
  const { code, out, lists } = setup('microsoft|azure|chrome');
  assert.equal(code, 0, out);
  assert.match(out, /left out microsoft-prod\.list/);
  assert.doesNotMatch(out, /::(warning|error)::/);
  assert.deepEqual(lists, ['azure-cli.sources.disabled', 'google-chrome.list.disabled', 'microsoft-prod.list.disabled', 'ubuntu.sources']);
});

test('an Ubuntu mirror that does not answer is left for the next one', () => {
  const { code, out } = setup('//archive\\.ubuntu\\.com');
  assert.equal(code, 0, out);
  assert.match(out, /package index ready from http:\/\/us\.archive\.ubuntu\.com/);
});

test('when no Ubuntu mirror answers, the step fails and names what it could not read', () => {
  const { code, out } = setup('ubuntu');
  assert.equal(code, 1, out);
  assert.match(out, /::error::.*http:\/\/mirrors\.edge\.kernel\.org/);
});
