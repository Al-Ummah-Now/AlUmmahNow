#!/usr/bin/env bash
# Runs, updates and rolls back the relay on its server, over SSH.
#
#   ./deploy.sh <root@host> deploy <image@sha256:…> [--now]   relay.env next to this script is sent along
#   ./deploy.sh <root@host> rollback [--now]                  back to the image before
#   ./deploy.sh <root@host> status | logs
#
# While somebody is live it stops and says so; --now goes on (encoders reconnect within seconds).
set -euo pipefail
cd "$(dirname "$0")"
host=${1:-} do=${2:-}
usage() { sed -n '2,8p' "$0"; exit 2; }
[[ $host =~ ^[a-z_][a-z0-9_-]*@[A-Za-z0-9.-]+$ ]] || usage

case $do in
  status) exec ssh "$host" 'docker exec rtmp-relay /rtmp-relay status | jq .; docker ps --filter name=rtmp-relay --format "{{.Status}}  {{.Image}}"; [ ! -e /run/reboot-required ] || echo "waiting for a quiet moment to restart for updates"' ;;
  logs) exec ssh "$host" 'docker logs --tail 200 rtmp-relay' ;;
  deploy)
    image=${3:-} now=${4:-}
    [[ $image =~ ^[a-z0-9.:/_-]+@sha256:[0-9a-f]{64}$ ]] || { echo "the image must be name@sha256:…, not a tag" >&2; exit 2; }
    [ -f relay.env ] || { echo "make relay.env from relay.env.example first" >&2; exit 2; }
    ssh "$host" 'test -e /opt/rtmp-relay/prepared' || { echo "the server is not prepared: run prepare-server.sh (a new server prepares itself in its first minutes)" >&2; exit 1; }
    scp -q compose.yml relay.env "$host:/opt/rtmp-relay/"
    ;;
  rollback) image=previous now=${3:-} ;;
  *) usage ;;
esac

ssh "$host" bash -s -- "$image" "${now:-}" <<'REMOTE'
set -euo pipefail
cd /opt/rtmp-relay
image=$1 now=${2:-}
current=$(sed -n 's/^RELAY_IMAGE=//p' .env 2>/dev/null || true)
[ "$image" != previous ] || image=$(cat previous 2>/dev/null) || { echo "there is no image to go back to" >&2; exit 1; }
live=$(docker exec rtmp-relay /rtmp-relay status 2>/dev/null | jq -r .streams || true)
if [ "${live:-0}" != 0 ] && [ "$now" != --now ]; then echo "$live live now; wait, or add --now" >&2; exit 3; fi

run() { # image: start it and wait until it is healthy
  { printf 'RELAY_IMAGE=%s\n' "$1"; grep '^RELAY_MEMORY=' relay.env || true; } >.env
  docker compose up -d --quiet-pull --remove-orphans || return 1
  for _ in $(seq 45); do
    [ "$(docker inspect -f '{{.State.Health.Status}}' rtmp-relay 2>/dev/null)" != healthy ] || return 0
    sleep 2
  done
  return 1
}
RELAY_IMAGE=$image docker compose pull --quiet
if run "$image"; then
  if [ -n "$current" ] && [ "$current" != "$image" ]; then echo "$current" >previous; fi
  docker image prune -af --filter until=720h >/dev/null
  echo "running $image"
else
  echo "$image did not become healthy:" >&2
  docker logs --tail 20 rtmp-relay >&2 || true
  if [ -n "$current" ]; then run "$current" && echo "back on $current" >&2; fi
  exit 1
fi
REMOTE
