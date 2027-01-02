import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * .github/actions/apt-install/apt-run.sh with folders in place of apt's and a stand-in for apt-get, whose mirrors
 * have a speed each. A crawling mirror is under 100 kB/s over 2 s here (in CI 250 kB/s over a minute).
 */
const SCRIPT = join(import.meta.dirname, '../../../.github/actions/apt-install/apt-run.sh');
const ARCHIVE = 'http://archive.ubuntu.com/ubuntu/';
const US = 'http://us.archive.ubuntu.com/ubuntu/';

/** Downloads `size` kB at the mirror's speed, goes on from a partial file, and holds a lock while it lives. Installs only from a complete download. */
const APT_GET = `
say() { echo "$*" >> "$LOG"; }
mirror=$(awk '/URIs/ { print $2 }' "$APT_DIR/sources.list.d/ubuntu.sources")
if [ "$1" = update ]; then exit 0; fi
if [ -f "$APT_DIR/lock" ] && kill -0 "$(cat "$APT_DIR/lock")" 2>/dev/null; then say "locked"; echo "E: Could not get lock"; exit 100; fi
echo $$ > "$APT_DIR/lock"
file=$APT_ARCHIVES_DIR/ffmpeg.deb
have=0; [ -f "$file" ] && have=$(($(wc -c < "$file") / 1024))
if grep -q Download-Only "\${APT_CONFIG:-/dev/null}"; then
  say "download from $mirror at $have"
  case "$SPEEDS" in *"$mirror=slow"*) chunk=2 ;; *"$mirror=steady"*) chunk=100 ;; *) chunk=$SIZE ;; esac
  while [ "$have" -lt "$SIZE" ]; do
    head -c $((chunk * 1024)) /dev/zero >> "$file"; have=$((have + chunk)); sleep 0.2
  done
  exit 0
fi
[ "$have" -ge "$SIZE" ] || { say "installs without its files"; exit 100; }
say "installed"`;

function install(speeds: Record<string, 'slow' | 'steady'>, size: number) {
  const dir = mkdtempSync(join(tmpdir(), 'apt-slow-'));
  try {
    const at = (name: string) => join(dir, name);
    for (const d of ['bin', 'apt/sources.list.d', 'apt/apt.conf.d', 'lists', 'archives']) mkdirSync(at(d), { recursive: true });
    writeFileSync(at('apt/sources.list.d/ubuntu.sources'), 'URIs: mirror+file:/etc/apt/apt-mirrors.txt\n');
    writeFileSync(at('log'), '');
    const command = (name: string, body: string) => { writeFileSync(at(`bin/${name}`), `#!/usr/bin/env bash\n${body}\n`); chmodSync(at(`bin/${name}`), 0o755); };
    command('sudo', 'exec "$@"');
    command('dpkg', 'exit 0');
    command('pgrep', 'exit 1'); // not the machine's own apt
    command('apt-get', APT_GET);
    // macOS has no timeout, and its sed takes the word after -i as a suffix
    if (process.platform === 'darwin') {
      command('timeout', 'shift 2; exec "$@"');
      command('sed', 'if [ "$1" = -i ]; then shift; exec /usr/bin/sed -i "" "$@"; fi; exec /usr/bin/sed "$@"');
    }
    const run = spawnSync('bash', [SCRIPT, '600', 'apt-get', 'install', '-y', 'ffmpeg'], {
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        ...process.env, PATH: `${at('bin')}:${process.env.PATH}`, APT_DIR: at('apt'), APT_LISTS_DIR: at('lists'), APT_ARCHIVES_DIR: at('archives'),
        APT_SLOW_WINDOW: '2', APT_SLOW_STEP: '1', APT_SLOW_KBPS: '100', LOG: at('log'), SIZE: String(size),
        SPEEDS: Object.entries(speeds).map(([mirror, speed]) => `${mirror}=${speed}`).join(' '),
      },
    });
    const log = readFileSync(at('log'), 'utf8').trim().split('\n');
    return { code: run.status, out: run.stdout + run.stderr, log };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const CONFIGURED = 'mirror+file:/etc/apt/apt-mirrors.txt';

/** The log line says this mirror went on from a part that was already there. */
function assertGoesOn(line: string | undefined, mirror: string) {
  const start = `download from ${mirror} at `;
  assert.ok(line?.startsWith(start), line);
  assert.ok(Number(line.slice(start.length)) > 0, line);
}

test('a crawling first mirror is given up for the next one, which installs', () => {
  const { code, out, log } = install({ [CONFIGURED]: 'slow' }, 4000);
  assert.equal(code, 0, out);
  assert.match(out, /gave up on a slow mirror, \d+ kB\/s over 2 s/);
  // No lock left behind, nothing half-installed, and the next mirror goes on from the part that is there
  assert.equal(log.length, 3, log.join('\n'));
  assert.equal(log[0], `download from ${CONFIGURED} at 0`);
  assertGoesOn(log[1], ARCHIVE);
  assert.equal(log[2], 'installed');
});

test('a large download at a healthy speed is not cut, however long it takes', () => {
  const { code, out, log } = install({ [CONFIGURED]: 'steady' }, 2000);
  assert.equal(code, 0, out);
  assert.deepEqual(log, [`download from ${CONFIGURED} at 0`, 'installed']);
  assert.doesNotMatch(out, /gave up/);
});

test('the last mirror has its full time, slow or not', () => {
  const { code, out, log } = install({ [CONFIGURED]: 'slow', [ARCHIVE]: 'slow', [US]: 'slow' }, 80);
  assert.equal(code, 0, out);
  assert.equal(out.match(/gave up/g)?.length, 2, out);
  assertGoesOn(log[2], US);
  assert.equal(log.at(-1), 'installed');
});
