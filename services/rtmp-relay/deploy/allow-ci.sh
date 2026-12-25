#!/usr/bin/env bash
# Lets CI deploy the relay to a prepared server, and do nothing else there. One connection as root; the relay is not
# touched. Run it again for a new CI key (the old one stops working), or after a change of server-deploy.sh or compose.yml.
#
#   ./allow-ci.sh <root@host> <CI's public key file> <domain the relay's and the live edge's names end in>
#
# It makes the user relay-deploy. Whatever that user's key asks for, SSH starts one program, server-deploy.sh, which root
# owns and which takes only the requests described in it: no shell, no files, no forwarding.
set -euo pipefail
if [ "${1:-}" != --on-server ]; then
  host=${1:-} key=${2:-} domain=${3:-} images=${RELAY_IMAGES:-ghcr.io/al-ummah-now/rtmp-relay}
  [[ $# = 3 && $host =~ ^root@[A-Za-z0-9.-]+$ && $domain =~ ^[a-z0-9.-]+$ && $images =~ ^[a-z0-9.:/_-]+$ ]] || { sed -n '2,8p' "$0"; exit 2; }
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  # Exactly one public key, never a private one
  [[ $(cat "$key") =~ ^ssh-ed25519\ [A-Za-z0-9+/=]+(\ [A-Za-z0-9@._-]+)?$ ]] || { echo "$key is not one ssh-ed25519 public key" >&2; exit 2; }
  cp "$key" "$work/key.pub"
  printf 'IMAGES=%s\nDOMAIN=%s\n' "$images" "$domain" >"$work/conf"
  cd "$(dirname "$0")"
  cp allow-ci.sh server-deploy.sh compose.yml "$work/"
  COPYFILE_DISABLE=1 tar -C "$work" -czf - key.pub conf allow-ci.sh server-deploy.sh compose.yml |
    ssh "$host" 'd=$(mktemp -d) && tar -xzf - -C "$d" --no-same-owner && bash "$d/allow-ci.sh" --on-server "$d"; r=$?; rm -rf "$d"; exit $r'
  exit
fi

cd "$2"
umask 022
export PATH=/usr/sbin:/usr/bin:/sbin:/bin DEBIAN_FRONTEND=noninteractive
[ -e /opt/rtmp-relay/prepared ] || { echo 'the server is not prepared: run prepare-server.sh first; nothing was changed' >&2; exit 1; }
{ command -v sudo && command -v curl; } >/dev/null || { apt-get -q -y -o DPkg::Lock::Timeout=300 update && apt-get -q -y -o DPkg::Lock::Timeout=300 install sudo curl; } >/dev/null
sshd=/etc/ssh/sshd_config.d/10-relay-deploy.conf rights=/etc/sudoers.d/rtmp-relay-deploy
undo() { rm -f "$sshd" "$rights" /etc/ssh/relay-deploy.keys; echo "$1; CI has no access, everything else is as before" >&2; exit 1; }

install -m 0755 server-deploy.sh /usr/local/sbin/rtmp-relay-deploy
install -D -m 0644 compose.yml /usr/local/share/rtmp-relay/compose.yml
install -m 0644 conf /etc/rtmp-relay-deploy.conf

# No password (not even a locked one, which some sshd settings refuse), no home; sh only because SSH needs one to start the program
id relay-deploy >/dev/null 2>&1 || useradd --system --user-group --no-create-home --home-dir / --shell /bin/sh relay-deploy
usermod -p '*' relay-deploy
[ "$(id -nG relay-deploy)" = relay-deploy ] || undo 'relay-deploy is in other groups'

# "" means: without arguments
printf 'relay-deploy ALL=(root) NOPASSWD: /usr/local/sbin/rtmp-relay-deploy ""\n' >rights
visudo -cqf rights || undo 'sudo does not take our rule'
install -m 0440 rights "$rights"
# root's files: the user cannot add a key. The limits are here twice, with the key and with the user.
printf 'restrict,command="sudo -n /usr/local/sbin/rtmp-relay-deploy" %s\n' "$(cat key.pub)" >keys
install -m 0644 keys /etc/ssh/relay-deploy.keys
cat >"$sshd" <<'F'
# Made by services/rtmp-relay/deploy/allow-ci.sh
Match User relay-deploy
  AuthorizedKeysFile /etc/ssh/relay-deploy.keys
  AuthenticationMethods publickey
  ForceCommand sudo -n /usr/local/sbin/rtmp-relay-deploy
  DisableForwarding yes
  PermitTTY no
  PermitUserRC no
  PermitTunnel no
F
# Read whole, as sshd does: ours must count for this user, and must not for root
mkdir -p /run/sshd
ci=$(sshd -T -C user=relay-deploy,host=x,addr=192.0.2.1) || undo 'sshd does not take our file'
root=$(sshd -T -C user=root,host=x,addr=192.0.2.1) || undo 'sshd does not take our file'
[[ $ci == *'forcecommand sudo -n /usr/local/sbin/rtmp-relay-deploy'* && $ci == *'disableforwarding yes'* && $ci == *'authorizedkeysfile /etc/ssh/relay-deploy.keys'* && $ci == *'passwordauthentication no'* && $root == *'forcecommand none'* ]] ||
  undo 'other SSH settings win over ours'
systemctl try-reload-or-restart ssh
echo "CI can deploy here. The server's key, for CI to compare: $(cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub)"
printf 'action=status\nend=yes\n' | /usr/local/sbin/rtmp-relay-deploy
