#!/usr/bin/env bash
# Leaves apt with a mirror that answers and a fresh package index, or exits 1.
#
# 2026-11-11: the runners' default mirror (azure.archive.ubuntu.com, through
# /etc/apt/apt-mirrors.txt) stopped resolving. apt-get update then "succeeded"
# with warnings ("Some index files failed to download") and every install either
# failed with exit 100 or retried the dead host for 15 minutes. Retrying the same
# mirror does not help: on a failed or partial update this switches the sources
# to the next mirror and tries again, each try time-boxed.
#
# 2027-01-02: packages.microsoft.com, a source the runner image adds, answered 429 and no Ubuntu mirror
# could help. Everything CI installs is in Ubuntu's own archive (Playwright downloads Chrome itself), so
# apt reads only that; a source that is still read and fails is named in the message.
set -uo pipefail

APT=${APT_DIR:-/etc/apt} # another folder in apt-setup.test.ts

printf 'Acquire::Retries "2";\nAcquire::http::Timeout "20";\nAcquire::https::Timeout "20";\n' \
  | sudo tee "$APT/apt.conf.d/80-ci-retries" > /dev/null

# Tries the mirror given as $1 first ("" or none: whatever the sources say now, the runner's
# default or a mirror an earlier call chose), so a retry can start from a different mirror.
#
# 2026-12-03: a slow azure mirror download timed out, but `timeout` ran as the runner user and
# could not stop the root apt it started; that apt kept dpkg's frontend lock through every retry.
# Every apt call is now time-boxed as root (sudo timeout --kill-after).
MIRRORS=("${1:-}" "http://archive.ubuntu.com/ubuntu/" "http://us.archive.ubuntu.com/ubuntu/" "http://mirrors.edge.kernel.org/ubuntu/")
SOURCES=("$APT/sources.list.d/ubuntu.sources" "$APT/sources.list")
PATTERN='mirror\+file:/etc/apt/apt-mirrors\.txt|https?://([a-z]+\.)?archive\.ubuntu\.com/ubuntu/?|https?://security\.ubuntu\.com/ubuntu/?|https?://mirrors\.edge\.kernel\.org/ubuntu/?'

use_mirror() {
  local m=$1 f
  [ -z "$m" ] && return 0
  for f in "${SOURCES[@]}"; do
    [ -f "$f" ] && sudo sed -i -E "s#${PATTERN}#${m}#g" "$f"
  done
  echo "apt: switched sources to $m"
}

# An apt killed by an earlier time-box can leave dpkg half-configured; the next apt call would
# then stop with "dpkg was interrupted". Finish that first (a no-op when nothing is pending).
sudo timeout --kill-after=15s 120 dpkg --configure -a || true

# Every time: installing Chrome adds its own source again. apt says nothing about a *.disabled file.
for f in "$APT"/sources.list.d/*.list "$APT"/sources.list.d/*.sources; do
  [ -f "$f" ] && [ "${f##*/}" != ubuntu.sources ] || continue
  sudo mv -f "$f" "$f.disabled" && echo "apt: left out ${f##*/}, CI installs nothing from it"
done

# The addresses apt could not read, each once: `https://host` or the runner's mirror list
unread() { grep -oE '^(W|E): Failed to fetch [^ ]+' <<< "$1" | sed -E 's#.* fetch ##; s#^(https?://[^/]+).*#\1#; s#/dists/.*##' | sort -u | tr '\n' ' '; }

last=
tries=${#MIRRORS[@]}
for m in "${MIRRORS[@]}"; do
  use_mirror "$m"
  tries=$((tries - 1))
  patient=
  [ "$tries" -eq 0 ] && patient=1
  out=$(sudo bash "$(dirname "${BASH_SOURCE[0]}")/apt-fetch.sh" ${patient:+--last} 180 apt-get update 2>&1)
  code=$?
  if [ "$code" -eq 0 ] && ! grep -qE '^(W|E): (Failed to fetch|Some index files failed)' <<< "$out"; then
    echo "apt: package index ready${m:+ from $m}"
    exit 0
  fi
  last=$(unread "$out")
  echo "::warning::apt-get update failed${m:+ on $m} (exit $code): $(grep -E '^(W|E):|gave up' <<< "$out" | sed 's/^::warning:://' | head -2 | tr '\n' ' ')"
done
echo "::error::apt-get update failed with every Ubuntu mirror; last not read: ${last:-nothing named, exit $code}"
exit 1
