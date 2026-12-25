#!/bin/bash
# The relay's deploy program. It lives on the server as /usr/local/sbin/rtmp-relay-deploy, is root's, and is the only thing
# CI's key can start (allow-ci.sh). It reads a request of name=value lines on stdin and takes nothing else: no command, no
# file, no name it does not know. deploy.sh writes the request.
#
#   action=deploy     image=…@sha256:… and the settings: that image and those settings run, or everything is as before
#   action=rollback   the image and settings before the last change
#   action=status
#   now=yes           although somebody is live (encoders connect again within seconds)
#   move=yes          although the relay's name changes: the server then serves another environment
#   end=yes           the last line, so that half a request is never carried out
#
# Exit codes: 1 it did not work and the relay is as before, 2 refused request, 3 somebody is live, 4 needs move=yes,
# 5 it did not work and neither does what ran before.
# What it prints ends up in a public log: never an address, a stream or the relay's own log.
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin HOME=/root LC_ALL=C
umask 022
# A connection that breaks does not stop it half way
trap '' HUP PIPE
say() { echo "$*" || true; }
die() { echo "$1" >&2 || true; exit "$2"; }

cd /opt/rtmp-relay
[ -e prepared ] || die 'the server is not prepared: run prepare-server.sh (a new server prepares itself in its first minutes)' 2

# Where images may come from and which names the relay may use. allow-ci.sh writes it; without it only root gets here.
IMAGES='' DOMAIN=''
# shellcheck source=/dev/null
[ ! -e /etc/rtmp-relay-deploy.conf ] || . /etc/rtmp-relay-deploy.conf

settings=(RELAY_TLS_HOST RELAY_EDGES RELAY_MAX_STREAMS RELAY_MAX_BUFFERED_MB RELAY_MEMORY GOMEMLIMIT)
declare -A q=()
while IFS= read -r line || [ -n "$line" ]; do
  [[ $line =~ ^([A-Za-z_]{2,30})=([-A-Za-z0-9.:/_@=,]{1,500})$ ]] || die 'refused: a line of the request is not name=value' 2
  name=${BASH_REMATCH[1]} value=${BASH_REMATCH[2]}
  [[ " action image now move end ${settings[*]} " == *" $name "* ]] || die 'refused: the request has a name it may not have' 2
  [ -z "${q[$name]:-}" ] || die "refused: $name is there twice" 2
  q[$name]=$value
# Whoever does not finish a request is not waited for
done < <(timeout 10 head -c 4096)
[ "${q[end]:-}" = yes ] || die 'refused: the request is not complete' 2
# Only now, so that an unfinished request keeps nobody out
exec 9>/run/rtmp-relay-deploy.lock
flock -w 10 9 || die 'another deploy is running' 1

want() { [[ ${q[$1]:-} =~ ^($2)$ ]] || die "refused: $1 is missing or not allowed" 2; }
ours() { [ -z "$DOMAIN" ] || [[ $1 == *".$DOMAIN" ]] || die 'refused: a name outside our domain' 2; }
name='([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]+'

setting() { { sed -n "s/^$2=//p" "$1/relay.env" | tail -1; } 2>/dev/null || true; }
running() { [ "$(docker inspect -f '{{.State.Running}}' rtmp-relay 2>/dev/null)" = true ]; }
health() { docker inspect -f '{{.State.Health.Status}}' rtmp-relay 2>/dev/null || echo 'not there'; }
counters() { timeout 10 docker exec rtmp-relay /rtmp-relay status 2>/dev/null; }
live() { # how many streams are on air: a number, or "unknown"
  if ! running; then echo 0; return; fi
  { counters | jq -er .streams; } 2>/dev/null || echo unknown
}

report() {
  local now; now=$(counters) || now='{}'
  jq -n --argjson s "$now" --arg image "$(sed -n 's/^RELAY_IMAGE=//p' .env 2>/dev/null)" --arg name "$(setting . RELAY_TLS_HOST)" --arg edges "$(setting . RELAY_EDGES)" \
    --arg state "$(health)" --arg before "$(sed -n 's/^RELAY_IMAGE=//p' last/.env 2>/dev/null)" --arg beforeName "$(setting last RELAY_TLS_HOST)" \
    --argjson restart "$([ -e /run/reboot-required ] && echo true || echo false)" \
    '{name:$name, edges:$edges, image:$image, state:$state, version:$s.version, streams:$s.streams, edgeOk:$s.edgeOk,
      certificateEnds:(if ($s.certificateEnds // 0) > 0 then ($s.certificateEnds | todate) else null end), rollbackTo:{name:$beforeName, image:$before}, restartWaiting:$restart}' || true
}

works() { # the container is healthy; then its name, its certificate and the way to the live edge, as an encoder sees them
  local host said='' i
  for ((i = 0; ; i++)); do
    [ "$(health)" != healthy ] || break
    [ "$i" -lt 45 ] || { say 'the container did not become healthy'; return 1; }
    sleep 2
  done
  host=$(setting . RELAY_TLS_HOST)
  # A new name gets its certificate during the first of these
  for ((i = 0; i < 20; i++)); do
    if said=$(curl -s --max-time 30 --resolve "$host:443:127.0.0.1" "https://$host/healthz") && jq -e '.problems - ["full"] == []' <<<"$said" >/dev/null 2>&1; then return 0; fi
    sleep 5
  done
  if jq -e .problems <<<"$said" >/dev/null 2>&1; then say "the relay runs, but: $(jq -r '.problems | join(", ")' <<<"$said")"; else say "https://$host has no valid certificate, or does not answer"; fi
  return 1
}
put() { install -m 0644 "$1/compose.yml" "$1/relay.env" "$1/.env" "$2/"; }
start() { put "$1" . && docker compose up -d --quiet-pull --remove-orphans >/dev/null 2>&1 && works; }

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/old" "$work/new"
[ ! -e .env ] || put . "$work/old"

want action 'deploy|rollback|status'
case ${q[action]} in
  status) report; exit ;;
  rollback)
    [ -e last/.env ] || die 'there is nothing to go back to' 1
    put last "$work/new"
    ;;
  deploy)
    want image '[a-z0-9.:/_-]+@sha256:[0-9a-f]{64}'
    [ -z "$IMAGES" ] || [[ ${q[image]} == "$IMAGES@sha256:"* ]] || die 'refused: not our image' 2
    want RELAY_TLS_HOST "$name"
    ours "${q[RELAY_TLS_HOST]}"
    want RELAY_EDGES "[a-z0-9]{1,16}=https://$name(,[a-z0-9]{1,16}=https://$name)*"
    IFS=, read -ra edges <<<"${q[RELAY_EDGES]}"
    for edge in "${edges[@]}"; do ours "${edge#*=https://}"; done
    want RELAY_MAX_STREAMS '[1-9][0-9]{0,2}'
    want RELAY_MAX_BUFFERED_MB '[1-9][0-9]{1,4}'
    want RELAY_MEMORY '[1-9][0-9]{2,4}m|[1-9][0-9]?g'
    want GOMEMLIMIT '[1-9][0-9]{1,4}MiB'
    for s in "${settings[@]}"; do echo "$s=${q[$s]}"; done >"$work/new/relay.env"
    # Settings only root on the server can make (the tests' certificate)
    [ ! -e local.env ] || cat local.env >>"$work/new/relay.env"
    printf 'RELAY_IMAGE=%s\nRELAY_MEMORY=%s\n' "${q[image]}" "${q[RELAY_MEMORY]}" >"$work/new/.env"
    cp /usr/local/share/rtmp-relay/compose.yml "$work/new/"
    ;;
esac

from=$(setting "$work/old" RELAY_TLS_HOST) to=$(setting "$work/new" RELAY_TLS_HOST)
image=$(sed -n 's/^RELAY_IMAGE=//p' "$work/new/.env")
if diff -r "$work/old" "$work/new" >/dev/null && [ "$(health)" = healthy ]; then
  say 'nothing to change: this image runs with these settings'; report; exit
fi
if [ -n "$from" ] && [ "$from" != "$to" ] && [ "${q[move]:-}" != yes ]; then die "this server is $from, not $to; nothing was changed" 4; fi
# Docker checks what it gets against the checksum in the name
docker pull -q "$image" >/dev/null 2>&1 || docker image inspect "$image" >/dev/null 2>&1 || die 'the image cannot be fetched; nothing was changed' 1
# As late as possible
on_air=$(live)
if [ "$on_air" != 0 ] && [ "${q[now]:-}" != yes ]; then die "$on_air live now; nothing was changed" 3; fi

if start "$work/new"; then
  if [ -e "$work/old/.env" ]; then mkdir -p last && put "$work/old" last; fi
  if [ -n "$from" ] && [ "$from" != "$to" ]; then
    # The certificate and key of the name it no longer has
    certs=$(docker volume inspect -f '{{.Mountpoint}}' rtmp-relay_certs)
    rm -f -- "${certs:?}/${from:?}" "${certs:?}/${from:?}+"*
  fi
  docker image prune -af --filter until=720h >/dev/null 2>&1 || true
  say 'done'; report; exit
fi
docker logs --tail 50 rtmp-relay 2>&1 | jq -Rr 'fromjson? | select(.level == "ERROR") | "\(.msg): \(.error // "")"' 2>/dev/null | tail -3 || true
[ -e "$work/old/.env" ] || die 'it does not work, and nothing ran here before' 5
say 'going back'
start "$work/old" || die 'what ran before does not work either' 5
report
die 'it did not work; the relay is as before' 1
