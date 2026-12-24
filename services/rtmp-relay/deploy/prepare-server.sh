#!/usr/bin/env bash
# Prepares a server that already exists (Debian 13, Ubuntu 24.04 or 26.04), as create-server.sh does for a new one.
#
#   ./prepare-server.sh <root@host>
#
# Signs in with an SSH key before anything is changed, and once more after password sign-in is off. If that second time
# fails, the server turns password sign-in on again by itself after 3 minutes. Safe to run again.
set -euo pipefail
cd "$(dirname "$0")"
host=${1:-}
[[ $# = 1 && $host =~ ^root@[A-Za-z0-9.-]+$ ]] || { sed -n '2,8p' "$0"; exit 2; }
# A connection of its own each time, with a key or not at all
key=(ssh -o BatchMode=yes -o PreferredAuthentications=publickey -o ControlPath=none -o ConnectTimeout=10)

"${key[@]}" "$host" true || { echo "no SSH key signs in to $host; nothing was changed" >&2; exit 1; }
"${key[@]}" "$host" "f=\$(mktemp) && cat >\$f && SETUP_SKIP_UPGRADE=${SETUP_SKIP_UPGRADE:+1} bash \$f --confirm-ssh </dev/null; r=\$?; rm -f \$f; exit \$r" <setup.sh
"${key[@]}" "$host" 'systemctl stop ssh-keys-only-undo.timer 2>/dev/null; test -e /etc/ssh/sshd_config.d/10-keys-only.conf' ||
  { echo 'the key no longer signs in; password sign-in comes back within 3 minutes' >&2; exit 1; }
echo "$host is ready: SSH takes keys only, ports 443 and 22 are open"
