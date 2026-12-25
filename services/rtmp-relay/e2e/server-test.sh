#!/usr/bin/env bash
# prepare-server.sh, allow-ci.sh and deploy.sh against a throwaway server: a container with systemd, SSH and password sign-in on, as
# a hosting company hands it over. Linux with Docker (CI). Usage: server-test.sh <debian:13|ubuntu:24.04|…> <relay image>
set -euo pipefail
cd "$(dirname "$0")/../deploy"
base=$1 image=$2 work=$(mktemp -d)
fail() {
  echo "FAILED: $*" >&2
  docker exec server sh -c 'date; systemctl list-timers --all --no-pager; ls -l /etc/ssh/keys-only-unconfirmed /etc/ssh/sshd_config.d; grep -rs Authentication /etc/ssh/sshd_config.d; sshd -T | grep -E "^(port|permitroot|password|kbd)"
    systemctl status --no-pager ssh.service ssh.socket ssh-keys-only-undo.timer ssh-keys-only-undo.service ssh-keys-only-undo-boot.service; journalctl --no-pager -n 60 -u "ssh*"' >&2 2>&1 || true
  exit 1
}
step() { echo "== $*"; }

step "a server with $base"
docker build -q -t server - >/dev/null <<D
FROM $base
RUN apt-get update -qq && apt-get install -y -qq systemd systemd-sysv dbus openssh-server iproute2 python3 udev kmod curl openssl >/dev/null \
 && rm -f /usr/sbin/policy-rc.d && echo 'root:let-me-in' | chpasswd && mkdir -p /etc/ssh/sshd_config.d \
 && printf 'PasswordAuthentication yes\nPermitRootLogin yes\n' >/etc/ssh/sshd_config.d/50-cloud-init.conf
CMD ["/sbin/init"]
D
docker run -d --name server --privileged --cgroupns=private --tmpfs /run --tmpfs /tmp -v /var/lib/docker -v /var/lib/containerd -v /lib/modules:/lib/modules:ro server >/dev/null
trap 'docker rm -fv server >/dev/null' EXIT
address() { docker inspect -f '{{.NetworkSettings.IPAddress}}' server | grep . || docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' server; }
ip=$(address) host=root@$(address)
ssh-keygen -q -t ed25519 -N '' -f "$work/key"
mkdir -p ~/.ssh
printf 'Host %s\n  IdentityFile %s\n  IdentitiesOnly yes\n  StrictHostKeyChecking no\n  UserKnownHostsFile %s\n  LogLevel ERROR\n' "$ip" "$work/key" "$work/known" >>~/.ssh/config
on() { docker exec server "$@"; }
opens() { timeout 3 bash -c "</dev/tcp/$ip/$1" 2>/dev/null; }
passwords() { # does the server offer password sign-in?
  local said; said=$(ssh -o BatchMode=yes -o PreferredAuthentications=none "$host" true 2>&1 || true)
  [[ $said == *'Permission denied ('* ]] || fail "SSH answered: $said"
  [[ $said == *password* ]]
}
for _ in $(seq 30); do ! opens 22 || break; sleep 1; done
opens 22 || fail 'the test server has no SSH'
export SETUP_SKIP_UPGRADE=1

step 'without a working key nothing changes'
if ./prepare-server.sh "$host"; then fail 'prepared without a key'; fi
passwords || fail 'password sign-in went away'
if on test -e /etc/rtmp-relay.nft; then fail 'something was changed'; fi

step 'prepare, twice'
on install -d -m 700 /root/.ssh
docker exec -i server tee /root/.ssh/authorized_keys <"$work/key.pub" >/dev/null
./prepare-server.sh "$host" >"$work/log" 2>&1 || { tail -40 "$work/log"; fail prepare; }
if passwords; then fail 'password sign-in is still on'; fi
on nft list table inet rtmp_relay >"$work/rules"
./prepare-server.sh "$host" >"$work/log" 2>&1 || { tail -40 "$work/log"; fail 'prepare again'; }
on nft list table inet rtmp_relay | diff "$work/rules" - || fail 'the second run changed the firewall'
if on test -e /etc/ssh/keys-only-unconfirmed || on systemctl is-active -q ssh-keys-only-undo.timer; then fail 'the way back to passwords is still armed'; fi

# From here the server is changed directly, without prepare-server.sh, which is what confirms the key
setup() { docker exec -e SETUP_SKIP_UPGRADE=1 -e SETUP_UNDO_SECONDS="$1" server bash /root/setup.sh --confirm-ssh >"$work/log" 2>&1; }
settings() { on sshd -T | sort; }
back_to_passwords() { on rm -f /etc/ssh/sshd_config.d/00-keys-only.conf; on systemctl reload ssh; settings >"$work/before"; }
as_before() { settings | diff "$work/before" - >&2 || fail "SSH is not as it was $1"; }
ssh_up() { for _ in $(seq 60); do ! opens 22 || return 0; sleep 1; done; fail 'no SSH after the restart'; }
docker cp -q setup.sh server:/root/setup.sh

step 'password sign-in comes back when nobody confirms the key'
for round in 1 2 3; do
  back_to_passwords
  passwords || fail 'the test could not turn passwords on'
  setup 6 || { tail -20 "$work/log" >&2; fail 'setup'; }
  # Nobody asks the server anything meanwhile: any activity can wake a timer that is late
  sleep 9
  passwords || fail "password sign-in did not come back, round $round"
  as_before "after the timer, round $round"
  on journalctl -q --no-pager -o short-monotonic -u ssh-keys-only-undo.timer -u ssh-keys-only-undo.service -n 3
done

step 'it also comes back when the server restarts first'
setup 600 || fail 'setup'
if passwords; then fail 'password sign-in is still on'; fi
docker restart -t 20 server >/dev/null
ssh_up
passwords || fail 'password sign-in did not come back after a restart'
as_before 'after a restart'

step 'a file of the hosting company cannot win'
on sh -c 'printf "PasswordAuthentication yes\n" >/etc/ssh/sshd_config.d/00-aaa.conf'
settings >"$work/before"
if setup 600; then fail 'a file that wins over ours was not noticed'; fi
as_before 'after refusing'
if on test -e /etc/ssh/keys-only-unconfirmed; then fail 'the way back is still armed'; fi
on rm /etc/ssh/sshd_config.d/00-aaa.conf

step 'confirmed, it stays off after a restart'
./prepare-server.sh "$host" >"$work/log" 2>&1 || { tail -20 "$work/log" >&2; fail 'prepare after all that'; }
on sh -c 'printf "PasswordAuthentication yes\nKbdInteractiveAuthentication yes\n" >/etc/ssh/sshd_config.d/50-cloud-init.conf'
docker restart -t 20 server >/dev/null
ssh_up
if passwords; then fail 'password sign-in came back although a key was confirmed'; fi
ssh -o BatchMode=yes "$host" true || fail 'the key does not sign in after the restart'

step 'images'
# A relay that always says one stream is on air
docker build -q -t relay:busy - >/dev/null <<D
FROM golang:1.26.12-alpine AS build
RUN printf '%s' 'package main; import ("fmt"; "os"; "syscall"); func main() { if len(os.Args) > 1 { fmt.Println("{\\"version\\":\\"busy\\",\\"streams\\":1}"); return }; panic(syscall.Exec("/relay", []string{"/relay"}, os.Environ())) }' >/w.go && CGO_ENABLED=0 go build -o /w /w.go
FROM $image AS relay
FROM $image
COPY --from=relay /rtmp-relay /relay
COPY --from=build /w /rtmp-relay
D
docker save "$image" relay:busy | docker exec -i server docker load -q >/dev/null
on docker run -d --name registry -p 5000:5000 registry:3 >/dev/null
for _ in $(seq 20); do ! on curl -sf -o /dev/null http://localhost:5000/v2/ || break; sleep 1; done
publish() { # tag, Dockerfile on stdin → name@digest. Two good images and one that cannot start, with digests
  docker exec -i server docker build -q -t "localhost:5000/relay:$1" - >/dev/null 2>&1
  on docker push -q "localhost:5000/relay:$1" >/dev/null
  on docker inspect -f '{{index .RepoDigests 0}}' "localhost:5000/relay:$1"
}
one=$(printf 'FROM %s\nLABEL v=1\n' "$image" | publish one)
two=$(printf 'FROM %s\nLABEL v=2\n' "$image" | publish two)
broken=$(printf 'FROM %s\nENTRYPOINT ["/rtmp-relay", "status"]\n' "$image" | publish broken)
# The label makes it an image of its own; without one Docker may give the name relay@… first
busy=$(printf 'FROM relay:busy\nLABEL v=busy\n' | publish busy)
for name in "$one" "$two" "$broken" "$busy"; do [[ $name == localhost:5000/relay@sha256:* ]] || fail "an image is called $name"; done
[ "$(printf '%s\n' "$one" "$two" "$broken" "$busy" | sort -u | wc -l)" = 4 ] || fail 'two of the images are the same'

# A certificate of our own, trusted on the server: no Let's Encrypt from a test. The volume is the one compose uses.
# shellcheck disable=SC2016
on sh -c 'openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=relay.ours.test -addext subjectAltName=DNS:relay.ours.test,DNS:moved.ours.test -keyout /root/key.pem -out /root/cert.pem 2>/dev/null
  cp /root/cert.pem /usr/local/share/ca-certificates/relay-test.crt && update-ca-certificates >/dev/null 2>&1
  docker volume create --label com.docker.compose.project=rtmp-relay --label com.docker.compose.volume=certs rtmp-relay_certs >/dev/null
  d=$(docker volume inspect -f "{{.Mountpoint}}" rtmp-relay_certs) && cp /root/*.pem "$d/" && touch "$d/relay.ours.test" "$d/relay.ours.test+rsa" && chown -R 65532:65532 "$d"'
docker cp -q server:/root/cert.pem "$work/cert.pem"
# The live edge: something on the server that answers /time
edge() {
  on sh -c 'mkdir -p /root/edge && touch /root/edge/time && nft insert rule inet rtmp_relay input iifname "br-*" tcp dport 8080 accept && systemd-run -q python3 -m http.server -d /root/edge 8080'
}
edge
# shellcheck disable=SC2016
on sh -c 'printf "RELAY_CERT_FILE=/certs/cert.pem\nRELAY_KEY_FILE=/certs/key.pem\nRELAY_ALLOW_HTTP_EDGE=local-tests-only\nRELAY_EDGES=live=http://$(ip -4 -o addr show docker0 | grep -oE "[0-9.]+/" | tr -d /):8080\n" >/opt/rtmp-relay/local.env'
settings_for() { # name [memory]
  printf '# a comment\nRELAY_TLS_HOST=%s\nRELAY_EDGES=live=https://edge.ours.test\nRELAY_MAX_STREAMS=25\nRELAY_MAX_BUFFERED_MB=100\n\nRELAY_MEMORY=%s\nGOMEMLIMIT=250MiB\n' "$1" "${2:-300m}" >"$work/$1.env"
  export RELAY_SETTINGS="$work/$1.env"
}

running() { on docker inspect -f '{{.Config.Image}}' rtmp-relay; }
started() { on docker inspect -f '{{.Id}} {{.State.StartedAt}}' rtmp-relay; }
serves() { on sed -n 's/^RELAY_TLS_HOST=//p' /opt/rtmp-relay/relay.env; }
health() { curl -s --cacert "$work/cert.pem" --resolve "relay.ours.test:443:$ip" --max-time 5 https://relay.ours.test/healthz; }
ends() { # expected exit code, command…
  local want=$1 code=0; shift
  timeout 400 "$@" >"$work/out" 2>&1 || code=$?
  [ "$code" = "$want" ] || { cat "$work/out" >&2; fail "exit $code instead of $want: $*"; }
}
settings_for relay.ours.test
step 'by hand: deploy, update, roll back'
ends 2 ./deploy.sh "$host" deploy localhost:5000/relay:one
ends 0 ./deploy.sh "$host" deploy "$one"
[ "$(running)" = "$one" ] || fail 'first deploy'
[ "$(on docker inspect -f '{{.Config.User}} {{.HostConfig.ReadonlyRootfs}} {{.HostConfig.CapDrop}} {{.HostConfig.Memory}}' rtmp-relay)" = '65532:65532 true [ALL] 314572800' ] || fail 'the container is not locked down'
ends 0 ./deploy.sh "$host" deploy "$two"
[ "$(running)" = "$two" ] || fail update
ends 0 ./deploy.sh "$host" rollback
[ "$(running)" = "$one" ] || fail rollback

step 'CI gets access, twice; the relay does not notice'
ssh-keygen -q -t ed25519 -N '' -f "$work/ci"
ssh-keygen -q -t ed25519 -N '' -f "$work/old"
ci=relay-deploy@$ip
printf 'Match host %s user relay-deploy\n  IdentityFile %s\n' "$ip" "$work/ci" >"$work/ssh" && cat ~/.ssh/config >>"$work/ssh" && cp "$work/ssh" ~/.ssh/config
before=$(started)
ends 2 ./allow-ci.sh "$host" "$work/ci" ours.test
export RELAY_IMAGES=localhost:5000/relay
ends 0 ./allow-ci.sh "$host" "$work/old.pub" ours.test
ends 255 ./deploy.sh "$ci" status
ends 0 ./allow-ci.sh "$host" "$work/ci.pub" ours.test
cat "$work/out"
[ "$(started)" = "$before" ] || fail 'the relay was restarted'
ends 0 ./deploy.sh "$ci" status
ends 255 ssh -o IdentitiesOnly=yes -i "$work/old" -F /dev/null -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null "$ci" true
ends 0 ssh -o BatchMode=yes "$host" 'test -w /etc/shadow'

step "CI's key does nothing else"
denied() { # what, command…: it must fail, and soon
  local what=$1 code=0; shift
  timeout 40 "$@" >"$work/out" 2>&1 || code=$?
  [ "$code" != 0 ] || fail "$what is possible"
  [ "$code" != 124 ] || fail "$what: no answer within 40 seconds"
}
asked() { # command, request → what CI's user is told
  local code=0
  timeout 40 ssh "$ci" "$1" >"$work/out" 2>&1 <<<"$2" || code=$?
  [ "$code" != 124 ] || fail "'$1': no answer within 40 seconds"
  cat "$work/out"
}
status=$(printf 'action=status\nend=yes\n')
for command in '' id 'cat /etc/shadow' '/usr/local/sbin/rtmp-relay-deploy; id' 'sudo -n id' bash; do
  said=$(asked "$command" id)
  [ "$said" = 'refused: a line of the request is not name=value' ] || fail "'$command' gave: $said"
  [[ $(asked "$command" "$status") == *'"streams": 0'* ]] || fail "'$command' is not simply the deploy program"
done
said=$(timeout 40 ssh -tt -o LogLevel=INFO "$ci" 2>&1 <<<"$status" || true)
[[ $said == *'PTY allocation request failed'* ]] || fail "a terminal: $said"
denied scp scp -q "$work/key.pub" "$ci:/tmp/x"
if on test -e /tmp/x; then fail 'a file was copied'; fi
denied sftp sftp -q -b /dev/null "$ci"
denied 'local forwarding' ssh -W localhost:5000 "$ci" </dev/null
denied 'remote forwarding' ssh -o ExitOnForwardFailure=yes -R 7777:localhost:22 "$ci" <<<"$status"
denied 'Docker as the user' docker exec server su relay-deploy -c 'docker ps'
denied 'sudo as the user' docker exec server su relay-deploy -c 'sudo -n id'
denied 'sudo with arguments' docker exec server su relay-deploy -c 'sudo -n /usr/local/sbin/rtmp-relay-deploy x'
if on su relay-deploy -c 'test -w /etc/ssh/relay-deploy.keys || test -w /usr/local/sbin/rtmp-relay-deploy || test -w /opt/rtmp-relay || test -w /etc/rtmp-relay-deploy.conf || test -w /usr/local/share/rtmp-relay'; then fail 'the user can change what root runs'; fi

step 'requests that are refused'
request() { { echo action=deploy; echo "image=$two"; grep "=" "$RELAY_SETTINGS"; } | sed -E "$1"; echo "${2-end=yes}"; }
refused() { request "$@" >"$work/request"; ends 2 ssh "$ci" <"$work/request"; grep -q '^refused' "$work/out" || fail "$(cat "$work/out")"; }
refused 's#^image=.*@#image=ghcr.io/somebody/relay@#'
refused 's#@sha256.*#:two#'
refused 's#^(RELAY_TLS_HOST)=.*#\1=relay.other.test#'
refused 's#^(RELAY_TLS_HOST)=.*#\1=relay.other-ours.test#'
refused 's#edge.ours.test#edge.other.test#'
refused 's#edge.ours.test#edge.ours.test,more=https://edge.other.test#'
refused 's#https:#http:#'
refused 's#^RELAY_MEMORY=.*#RELAY_MEMORY=300m;id#'
# shellcheck disable=SC2016
refused 's#^RELAY_MEMORY=.*#RELAY_MEMORY=$(id)#'
refused 's#^GOMEMLIMIT=.*#RELAY_CERT_FILE=/x#'
refused '/^GOMEMLIMIT=/d'
refused 's#^action=.*#action=shell#'
refused '' now=yes
refused '' $'image=x\nend=yes'
refused '' "$(head -c 5000 /dev/zero | tr '\0' a)"

step 'clients that stay connected and never finish'
sleep 60 | ssh "$ci" >"$work/silent" 2>&1 &
{ echo action=status; sleep 60; } | ssh "$ci" >"$work/half" 2>&1 &
sleep 2
# Others get in meanwhile, well before those two are given up
ends 0 timeout 6 ./deploy.sh "$ci" status
sleep 12
for client in silent half; do
  grep -q 'refused: the request is not complete' "$work/$client" || fail "the $client client is still waited for"
done
[ "$(started)" = "$before" ] || fail 'a refused request changed something'

step 'CI: update, nothing to change, new settings, roll back'
ends 0 ./deploy.sh "$ci" deploy "$two"
[ "$(running)" = "$two" ] || fail 'update by CI'
before=$(started)
ends 0 ./deploy.sh "$ci" deploy "$two"
[ "$(started)" = "$before" ] || fail 'restarted without a reason'
settings_for relay.ours.test 310m
ends 0 ./deploy.sh "$ci" deploy "$two"
[ "$(on docker inspect -f '{{.HostConfig.Memory}}' rtmp-relay)" = 325058560 ] || fail 'the new settings do not count'
ends 0 ./deploy.sh "$ci" rollback
[ "$(on docker inspect -f '{{.HostConfig.Memory}}' rtmp-relay)" = 314572800 ] || fail 'the settings did not go back'

step 'CI: somebody is live'
settings_for relay.ours.test
ends 0 ./deploy.sh "$ci" deploy "$busy"
before=$(started)
ends 3 ./deploy.sh "$ci" deploy "$one"
ends 3 ./deploy.sh "$ci" rollback
[ "$(started)" = "$before" ] || fail 'a live stream was cut off'
ends 0 ./deploy.sh "$ci" deploy "$one" --now
[ "$(running)" = "$one" ] || fail '--now did not go on'

step 'CI: the server moves to another name'
settings_for moved.ours.test
before=$(started)
ends 4 ./deploy.sh "$ci" deploy "$one"
[ "$(started)" = "$before" ] || fail 'moved without --move'
ends 0 ./deploy.sh "$ci" deploy "$one" --move
[ "$(serves)" = moved.ours.test ] || fail 'not moved'
certs=$(on docker volume inspect -f '{{.Mountpoint}}' rtmp-relay_certs)
if on test -e "$certs/relay.ours.test" || on test -e "$certs/relay.ours.test+rsa"; then fail 'the old certificate is still there'; fi
on test -e "$certs/cert.pem" || fail 'too much was deleted'
# A name without a valid certificate: all of the old settings come back
settings_for absent.ours.test
ends 1 ./deploy.sh "$ci" deploy "$two" --move
grep -q 'has no valid certificate' "$work/out" || fail "$(cat "$work/out")"
[ "$(serves) $(running)" = "moved.ours.test $one" ] || fail 'not back on the name before'
settings_for relay.ours.test
ends 0 ./deploy.sh "$ci" deploy "$one" --move

step 'firewall'
on systemd-run -q python3 -m http.server 9999
for _ in $(seq 10); do ! on curl -sf -o /dev/null http://localhost:9999/ || break; sleep 1; done
on curl -sf -o /dev/null http://localhost:9999/ || fail 'the test program does not answer on the server itself'
firewall() {
  health | grep -q '"version"' || fail '443 is not open'
  opens 22 || fail '22 is not open'
  if opens 9999; then fail 'a program on the server is reachable'; fi
  if opens 5000; then fail 'a port Docker published is reachable'; fi
}
firewall

step 'restart of the server'
docker restart -t 20 server >/dev/null
[ "$(address)" = "$ip" ] || fail 'the test server has another address now'
for _ in $(seq 60); do ! health | grep -q '"version"' || break; sleep 1; done
on docker start registry >/dev/null
on curl -sf -o /dev/null --retry 10 --retry-connrefused http://localhost:5000/v2/ || fail 'registry'
firewall

step 'an image that does not work'
for _ in $(seq 30); do ! ssh -o BatchMode=yes "$host" true 2>/dev/null || break; sleep 1; done
edge
ends 1 ./deploy.sh "$ci" deploy "$broken"
[ "$(running)" = "$one" ] || fail 'not back on the image before the broken one'
ends 0 ./deploy.sh "$ci" status
cat "$work/out"
echo "$base: ok"
