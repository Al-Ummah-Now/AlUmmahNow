#!/usr/bin/env bash
# prepare-server.sh and deploy.sh against a throwaway server: a container with systemd, SSH and password sign-in on, as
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
docker save "$image" | docker exec -i server docker load -q >/dev/null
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

# A certificate of our own: no Let's Encrypt from a test. The volume is the one compose uses.
# shellcheck disable=SC2016
on sh -c 'openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=relay.test -addext subjectAltName=DNS:relay.test -keyout /root/key.pem -out /root/cert.pem 2>/dev/null
  docker volume create --label com.docker.compose.project=rtmp-relay --label com.docker.compose.volume=certs rtmp-relay_certs >/dev/null
  d=$(docker volume inspect -f "{{.Mountpoint}}" rtmp-relay_certs) && cp /root/*.pem "$d/" && chown -R 65532:65532 "$d"'
docker cp -q server:/root/cert.pem "$work/cert.pem"
cat >relay.env <<ENV
RELAY_TLS_HOST=relay.test
RELAY_EDGES=live=https://edge.test
RELAY_CERT_FILE=/certs/cert.pem
RELAY_KEY_FILE=/certs/key.pem
RELAY_MEMORY=300m
ENV

running() { on docker inspect -f '{{.Config.Image}}' rtmp-relay; }
health() { curl -s --cacert "$work/cert.pem" --resolve "relay.test:443:$ip" --max-time 5 https://relay.test/healthz; }
step 'deploy, update, roll back'
if ./deploy.sh "$host" deploy localhost:5000/relay:one 2>/dev/null; then fail 'a tag was taken'; fi
./deploy.sh "$host" deploy "$one" 2>/dev/null
[ "$(running)" = "$one" ] || fail 'first deploy'
[ "$(on docker inspect -f '{{.Config.User}} {{.HostConfig.ReadonlyRootfs}} {{.HostConfig.CapDrop}} {{.HostConfig.Memory}}' rtmp-relay)" = '65532:65532 true [ALL] 314572800' ] || fail 'the container is not locked down'
./deploy.sh "$host" deploy "$two" 2>/dev/null
[ "$(running)" = "$two" ] || fail update
./deploy.sh "$host" rollback 2>/dev/null
[ "$(running)" = "$one" ] || fail rollback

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
if ./deploy.sh "$host" deploy "$broken" 2>/dev/null; then fail 'a broken image was accepted'; fi
[ "$(running)" = "$one" ] || fail 'not back on the image before the broken one'
./deploy.sh "$host" status
rm relay.env
echo "$base: ok"
