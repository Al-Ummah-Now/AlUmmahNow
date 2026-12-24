#!/usr/bin/env bash
# deploy.sh against this machine as if it were the relay's server: first deploy, update, rollback and a broken
# image. Linux with Docker, sudo and an SSH server (CI). Usage: deploy-test.sh <image>
set -euo pipefail
cd "$(dirname "$0")/../deploy"
image=$1 host=root@localhost dir=/opt/rtmp-relay
work=$(mktemp -d)
fail() { echo "FAILED: $*" >&2; docker logs --tail 20 rtmp-relay >&2 || true; exit 1; }

# SSH to root here
ssh-keygen -q -t ed25519 -N '' -f "$work/key"
sudo install -d -m 700 /root/.ssh && sudo tee -a /root/.ssh/authorized_keys >/dev/null <<<"$(cat "$work/key.pub")"
sudo systemctl start ssh
mkdir -p ~/.ssh && ssh-keyscan -H localhost >>~/.ssh/known_hosts 2>/dev/null
printf 'Host localhost\n  IdentityFile %s\n' "$work/key" >>~/.ssh/config

# Some CI machines have a web server of their own on this port
sudo ss -ltnp 'sport = :443'
sudo fuser -k 443/tcp || true

# What cloud-init prepares
sudo install -d $dir && sudo touch $dir/prepared
command -v docker-compose >/dev/null || printf '#!/bin/sh\nexec docker compose "$@"\n' | sudo install -m 755 /dev/stdin /usr/local/bin/docker-compose

# Two good images and one that cannot start, in a registry, so they have digests
docker run -d --name registry -p 127.0.0.1:5000:5000 registry:3 >/dev/null
sleep 3
publish() { # tag, Dockerfile on stdin → name@digest
  docker build -q -t "localhost:5000/relay:$1" - >/dev/null
  docker push -q "localhost:5000/relay:$1" >/dev/null
  docker inspect -f '{{index .RepoDigests 0}}' "localhost:5000/relay:$1"
}
one=$(printf 'FROM %s\nLABEL v=1\n' "$image" | publish one)
two=$(printf 'FROM %s\nLABEL v=2\n' "$image" | publish two)
broken=$(printf 'FROM %s\nENTRYPOINT ["/rtmp-relay", "status"]\n' "$image" | publish broken)

# A certificate of our own: no Let's Encrypt from a test. The volume is the one compose uses.
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost -addext subjectAltName=DNS:localhost -keyout "$work/key.pem" -out "$work/cert.pem" 2>/dev/null
docker volume create --label com.docker.compose.project=rtmp-relay --label com.docker.compose.volume=certs rtmp-relay_certs >/dev/null
docker run --rm -v rtmp-relay_certs:/certs -v "$work:/w:ro" alpine sh -c 'cp /w/*.pem /certs/ && chown -R 65532:65532 /certs'
cat >relay.env <<ENV
RELAY_TLS_HOST=localhost
RELAY_EDGES=live=https://edge.test
RELAY_CERT_FILE=/certs/cert.pem
RELAY_KEY_FILE=/certs/key.pem
RELAY_MEMORY=300m
ENV

running() { docker inspect -f '{{.Config.Image}}' rtmp-relay; }
if ./deploy.sh $host deploy "localhost:5000/relay:one" 2>/dev/null; then fail 'a tag was taken'; fi
./deploy.sh $host deploy "$one"
[ "$(running)" = "$one" ] || fail first deploy
curl --silent --cacert "$work/cert.pem" --max-time 5 https://localhost/healthz -o "$work/health" -w '%{http_code}\n'
cat "$work/health"
[ "$(docker inspect -f '{{.Config.User}} {{.HostConfig.ReadonlyRootfs}} {{.HostConfig.CapDrop}} {{.HostConfig.Memory}}' rtmp-relay)" = '65532:65532 true [ALL] 314572800' ] || fail 'the container is not locked down'
./deploy.sh $host deploy "$two"
[ "$(running)" = "$two" ] || fail update
./deploy.sh $host rollback
[ "$(running)" = "$one" ] || fail rollback
if ./deploy.sh $host deploy "$broken"; then fail 'a broken image was accepted'; fi
[ "$(running)" = "$one" ] || fail 'not back on the image before the broken one'
./deploy.sh $host status
echo 'deploy, update, rollback and automatic way back: ok'
