#!/usr/bin/env bash
# Prepares a server that already exists (Debian 13, Ubuntu 24.04 or 26.04), as create-server.sh does for a new one.
#
#   ./prepare-server.sh <root@host>
#
# Signs in with an SSH key before anything is changed, and once more after password sign-in is off. If that second time
# fails, the server takes that back by itself after 3 minutes, or when it restarts before. Safe to run again.
set -euo pipefail
cd "$(dirname "$0")"
host=${1:-}
[[ $# = 1 && $host =~ ^root@[A-Za-z0-9.-]+$ ]] || { sed -n '2,8p' "$0"; exit 2; }
# A connection of its own each time, with a key or not at all
key=(ssh -o BatchMode=yes -o PreferredAuthentications=publickey -o ControlPath=none -o ConnectTimeout=10)

"${key[@]}" "$host" true || { echo "no SSH key signs in to $host; nothing was changed" >&2; exit 1; }
"${key[@]}" "$host" "f=\$(mktemp) && cat >\$f && SETUP_SKIP_UPGRADE=${SETUP_SKIP_UPGRADE:+1} bash \$f --confirm-ssh </dev/null; r=\$?; rm -f \$f; exit \$r" <setup.sh
# A new connection: only a key gets in now. Deleting the file is what keeps it so.
"${key[@]}" "$host" 'rm -f /etc/ssh/keys-only-unconfirmed; sync; systemctl stop ssh-keys-only-undo.timer; test -e /etc/ssh/sshd_config.d/00-keys-only.conf' ||
  { echo 'not confirmed with a key: password sign-in comes back within 3 minutes of being turned off, or when the server restarts' >&2; exit 1; }
echo "$host is ready: SSH takes keys only, ports 443 and 22 are open"
