#!/usr/bin/env bash
# bash apt-run.sh SECONDS COMMAND...: runs a command that installs through apt-get, as root, on a mirror that
# answers and is not too slow. Each try starts from a different mirror. It downloads first (apt-fetch.sh)
# and then runs the command on what is there, for at most SECONDS. Every time limit runs as root so it can stop apt
# itself (an apt left running keeps the dpkg lock through every retry).
set -uo pipefail
here=$(dirname "${BASH_SOURCE[0]}")
limit=$1
shift

LAST=http://us.archive.ubuntu.com/ubuntu/
for mirror in "" http://archive.ubuntu.com/ubuntu/ "$LAST"; do
  last=
  [ "$mirror" = "$LAST" ] && last=1
  if bash "$here/apt-setup.sh" "$mirror" \
    && sudo bash "$here/apt-fetch.sh" ${last:+--last} 600 "$@" \
    && sudo timeout --kill-after=15s "$limit" "$@"; then
    exit 0
  fi
  echo "::warning::failed on ${mirror:-the configured mirror}: $*"
done
exit 1
