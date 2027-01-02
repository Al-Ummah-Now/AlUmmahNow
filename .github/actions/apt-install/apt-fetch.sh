#!/usr/bin/env bash
# sudo bash apt-fetch.sh [--last] SECONDS COMMAND...
#
# Runs a command that calls apt-get so that apt only downloads, and gives up when the download crawls
# (exit 75): under 250 kB/s over a whole minute. apt itself can only give up on a connection that is silent.
# A large download at a healthy speed goes on, up to SECONDS. With --last there is no other mirror to
# go to, so a slow one may take all of SECONDS.
#
# dpkg does not run here, so a download that is cut leaves nothing half-installed; apt goes on from the
# files it has when the next mirror is asked.
#
# 2027-01-02: the runner's mirror gave ffmpeg at 114 kB/s, which used up the 10 minutes of the
# install; the next mirror had it in 13 seconds.
set -uo pipefail

last=
if [ "$1" = --last ]; then last=1; shift; fi
limit=$1
shift

# Shorter, and other folders, in apt-slow-mirror.test.ts
WINDOW=${APT_SLOW_WINDOW:-60}
STEP=${APT_SLOW_STEP:-5}
MIN_KBPS=${APT_SLOW_KBPS:-250}
FOLDERS=("${APT_LISTS_DIR:-/var/lib/apt/lists}" "${APT_ARCHIVES_DIR:-/var/cache/apt/archives}")

APT_CONFIG=$(mktemp)
export APT_CONFIG
trap 'rm -f "$APT_CONFIG"' EXIT
echo 'APT::Get::Download-Only "true";' > "$APT_CONFIG"
chmod 644 "$APT_CONFIG" # apt downloads as a user of its own

size_kb() { du -sk "${FOLDERS[@]}" 2>/dev/null | awk '{ sum += $1 } END { print sum + 0 }'; }

timeout --kill-after=15s "$limit" "$@" &
pid=$!

steps=$((WINDOW / STEP))
grown=() # kB of each step; an index that is replaced by a smaller one is no growth, not a loss
before=$(size_kb)
while true; do
  for _ in $(seq $((STEP * 5))); do sleep 0.2; kill -0 "$pid" 2>/dev/null || break 2; done
  now=$(size_kb)
  grown+=("$((now > before ? now - before : 0))")
  before=$now
  [ -z "$last" ] && [ "${#grown[@]}" -ge "$steps" ] || continue
  sum=0
  for kb in "${grown[@]:$((${#grown[@]} - steps))}"; do sum=$((sum + kb)); done
  [ "$sum" -lt $((MIN_KBPS * WINDOW)) ] || continue
  kill -TERM "$pid" # timeout hands it on to apt, and kills what is still there 15 s later
  wait "$pid" 2>/dev/null
  # apt is the command's grandchild with Playwright: its locks are free once it is gone
  for _ in $(seq 20); do pgrep -x apt-get > /dev/null || break; sleep 1; done
  echo "::warning::apt: gave up on a slow mirror, $((sum / WINDOW)) kB/s over $WINDOW s"
  exit 75
done
wait "$pid"
