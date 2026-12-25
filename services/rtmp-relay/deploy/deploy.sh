#!/usr/bin/env bash
# Runs, updates and rolls back the relay on its server. CI does this (.github/workflows/rtmp-relay-deploy.yml); by hand it
# needs root's key.
#
#   ./deploy.sh <user@host> deploy <image@sha256:…> [--now] [--move]   with the settings in relay.env next to this script
#   ./deploy.sh <user@host> rollback [--now] [--move]                  the image and settings before the last change
#   ./deploy.sh <user@host> status
#   ./deploy.sh <root@host> logs
#
# It checks the new relay from the certificate to the live edge, and goes back by itself when that fails. While somebody is
# live it stops and says so; --now goes on (encoders reconnect within seconds). --move lets the relay's name change.
# RELAY_SETTINGS names another settings file. The server does the work: server-deploy.sh.
set -euo pipefail
host=${1:-} do=${2:-}
RELAY_SETTINGS=$(realpath "${RELAY_SETTINGS:-$(dirname "$0")/relay.env}" 2>/dev/null || true)
cd "$(dirname "$0")"
usage() { sed -n '2,12p' "$0"; exit 2; }
[[ $host =~ ^[a-z_][a-z0-9_-]*@[A-Za-z0-9.-]+$ && $do =~ ^(deploy|rollback|status|logs)$ ]] || usage
shift 2
if [ "$do" = logs ]; then exec ssh "$host" 'docker logs --tail 200 rtmp-relay'; fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
{
  echo "action=$do"
  if [ "$do" = deploy ]; then
    [[ ${1:-} =~ ^[a-z0-9.:/_-]+@sha256:[0-9a-f]{64}$ ]] || { echo 'the image must be name@sha256:…, not a tag' >&2; exit 2; }
    [ -f "$RELAY_SETTINGS" ] || { echo 'make relay.env from relay.env.example first' >&2; exit 2; }
    echo "image=$1"
    grep -vE '^(#|$)' "$RELAY_SETTINGS"
    shift
  fi
  for flag; do case $flag in --now) echo now=yes ;; --move) echo move=yes ;; *) usage >&2 ;; esac; done
  echo end=yes
} >"$work/request"

if [[ $host == root@* && $do == deploy ]]; then
  # Root also brings the server's part up to date
  cp server-deploy.sh compose.yml "$work/"
  COPYFILE_DISABLE=1 tar -C "$work" -czf - request server-deploy.sh compose.yml | ssh "$host" 'set -e; d=$(mktemp -d); trap "rm -rf $d" EXIT; tar -xzf - -C "$d" --no-same-owner
    install -m 0755 "$d/server-deploy.sh" /usr/local/sbin/rtmp-relay-deploy; install -D -m 0644 "$d/compose.yml" /usr/local/share/rtmp-relay/compose.yml
    /usr/local/sbin/rtmp-relay-deploy <"$d/request"'
else
  ssh "$host" /usr/local/sbin/rtmp-relay-deploy <"$work/request"
fi
